// BOLTIV Gift Card (VTUGATE). Card code, PIN, CVV and photos are never stored or logged.
const crypto=require("node:crypto");
module.exports=function(d){
const {db,pool,send,body,clean,userFromToken,verifyPassword,addFinancialLedger,addNotification,getPlatformSetting,rateLimit,rateLimitedResponse,adminFromToken,requireAdminCsrf}=d;
const KEY=process.env.VTUGATE_API_KEY||"";
const BASE=(process.env.VTUGATE_API_BASE_URL||"https://api.vtugate.com").replace(/\/+$/,"")+"/api/v1/giftcards/";
const cache=new Map();
const ready=db(`CREATE TABLE IF NOT EXISTS gift_card_orders(reference TEXT PRIMARY KEY,user_id TEXT NOT NULL,order_no TEXT,card_name TEXT,face NUMERIC,status TEXT NOT NULL DEFAULT 'checking',margin_pct NUMERIC NOT NULL,amount NUMERIC NOT NULL,fail_reason TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
const ready2=ready.then(async()=>{
  await db(`ALTER TABLE gift_card_orders ADD COLUMN IF NOT EXISTS to_balance BOOLEAN NOT NULL DEFAULT FALSE`);
  await db(`CREATE TABLE IF NOT EXISTS gift_card_withdrawals(id BIGSERIAL PRIMARY KEY,user_id TEXT NOT NULL,kind TEXT NOT NULL,amount NUMERIC(14,2) NOT NULL CHECK(amount>0),bank TEXT,account_number TEXT,account_name TEXT,status TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
});
ready2.catch(e=>console.error("GIFT CARD TABLE:",e.message));

async function call(path,params,form){
  const r=await fetch(BASE+path,{method:"POST",headers:{Authorization:`Bearer ${KEY}`},body:form||new URLSearchParams(params||{}),signal:AbortSignal.timeout(30000)});
  const j=await r.json().catch(()=>({}));
  if(!r.ok||j.status!==true){console.error("GIFT CARD API FAILED:",path,"HTTP",r.status,String(j.message||"(no message)").slice(0,200));const e=new Error(j.message||"Gift card provider error.");e.rejected=r.status<500&&j.status===false&&![408,409,429].includes(r.status);throw e;}
  return j.data;
}
async function cached(key,path,params){const c=cache.get(key);if(c&&Date.now()-c.at<600000)return c.v;const v=await call(path,params);cache.set(key,{at:Date.now(),v});return v;}
const settings=async()=>({enabled:false,margin:5,...(await getPlatformSetting("gift_cards",{}))});
const net=(payout,margin)=>Math.floor(Number(payout)*(100-Number(margin)))/100;

async function quote(b,margin){
  const card_id=Number(b.card_id),sku_id=clean(b.sku_id),card_balance=Number(b.card_balance);
  const sku=(await cached("s"+card_id,"skus",{card_id})).items.find(s=>s.card_category_id===sku_id);
  if(!sku||sku.gift_card_type!==1)throw new Error("This card type isn't available.");
  if(!(card_balance>=Number(sku.min_balance)&&card_balance<=Number(sku.max_balance)))throw new Error(`Card value must be ${sku.min_balance} to ${sku.max_balance}.`);
  const q=await call("rate",{card_id,sku_id,card_balance,card_num:1});
  return {card_id,sku_id,card_balance,amount:net(q.payout,margin)};
}

// Credits the wallet once, only when VTUGATE's own order record says success and credited.
async function settle(ref,o){
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const g=(await c.query(`SELECT * FROM gift_card_orders WHERE reference=$1 FOR UPDATE`,[ref])).rows[0];
    if(!g||g.status!=="checking"){await c.query("ROLLBACK");return;}
    const ok=o.status==="success"&&o.credited===true,bad=o.status==="failed";
    const amount=ok?net(o.payout,g.margin_pct):Number(g.amount);
    if(ok&&!(amount>0))throw new Error("Invalid payout for "+ref);
    await c.query(`UPDATE gift_card_orders SET status=$2,amount=$3,order_no=COALESCE($4,order_no),fail_reason=$5,to_balance=$6,updated_at=NOW() WHERE reference=$1`,[ref,ok?"success":bad?"failed":"checking",amount,o.order_no||null,bad?clean(o.fail_reason)||"Card rejected.":null,ok]);
    await c.query("COMMIT");
    if(ok||bad)addNotification(g.user_id,ok?"Gift card approved":"Gift card rejected",ok?`₦${amount.toLocaleString("en-NG")} added to your gift card balance.`:clean(o.fail_reason)||"Your card was not accepted.","transaction")?.catch?.(()=>{});
  }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
}
async function refresh(ref){await settle(ref,await call("order",{reference:ref}));}
setInterval(async()=>{try{
  const r=await db(`UPDATE gift_card_orders SET updated_at=NOW() WHERE reference IN(SELECT reference FROM gift_card_orders WHERE status='checking' AND updated_at<NOW()-INTERVAL '2 minutes' ORDER BY updated_at LIMIT 10) RETURNING reference`);
  for(const x of r.rows)await refresh(x.reference).catch(async e=>{
    console.error("GIFT CARD POLL:",x.reference,e.message);
    if(!/order not found/i.test(e.message))return;
    // The provider still has no record after 30 minutes, so the card never reached them: close the order.
    const old=await db(`SELECT 1 FROM gift_card_orders WHERE reference=$1 AND created_at<NOW()-INTERVAL '30 minutes'`,[x.reference]);
    if(old.rows.length)await settle(x.reference,{status:"failed",fail_reason:"Your card did not reach our provider. Please submit it again."});
  });
}catch(e){console.error("GIFT CARD POLL:",e.message);}},60000).unref();

async function upload(url){
  const m=/^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(url));if(!m)throw new Error("Invalid card photo.");
  const f=new FormData();f.append("image",new Blob([Buffer.from(m[2],"base64")],{type:"image/"+m[1]}),"card."+m[1]);
  return (await call("upload-image",null,f)).url;
}

async function sell(req,user){
  const b=await body(req),s=await settings(),uid=String(user.user_id);
  if(!s.enabled)throw new Error("BOLTIV Gift Card is currently unavailable.");
  const sec=(await db(`SELECT transaction_pin_hash FROM user_security WHERE user_id=$1`,[uid])).rows[0];
  if(!sec?.transaction_pin_hash)throw new Error("Please set your Transaction PIN first.");
  if(!verifyPassword(String(b.transactionPin||""),sec.transaction_pin_hash))throw new Error("Incorrect Transaction PIN.");
  if(!/^[A-Za-z0-9-]{8,30}$/.test(b.requestId||""))throw new Error("Invalid request.");
  const ref="BGC-"+crypto.createHash("sha256").update(uid+b.requestId).digest("hex").slice(0,24);
  if((await db(`SELECT 1 FROM gift_card_orders WHERE reference=$1`,[ref])).rows.length)return {message:"This card was already submitted."};
  const q=await quote(b,s.margin);
  if(q.amount<Number(b.expected)-0.01)throw new Error("The rate has dropped. Check the new rate and submit again.");
  const code=clean(b.code),photos=Array.isArray(b.images)?b.images.slice(0,2):[];
  if(!code&&!photos.length)throw new Error("Enter the card code or add a photo.");
  const images=[];for(const p of photos)images.push(await upload(p));
  const ins=await db(`INSERT INTO gift_card_orders(reference,user_id,card_name,face,margin_pct,amount) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING reference`,[ref,uid,clean(b.cardName).slice(0,60),q.card_balance,s.margin,q.amount]);
  if(!ins.rows.length)return {message:"This card was already submitted."};
  const p={card_id:q.card_id,sku_id:q.sku_id,card_balance:q.card_balance,reference:ref};
  if(code)p.code=code;if(b.pin)p.pin=clean(b.pin);if(b.cvv)p.cvv=clean(b.cvv);if(images.length)p.images=JSON.stringify(images);
  try{await settle(ref,await call("sell",p));}
  catch(e){
    if(e.rejected){await settle(ref,{status:"failed",fail_reason:e.message});throw new Error(e.message);}
    console.error("GIFT CARD SELL UNCONFIRMED:",ref,e.message); // stays "checking"; poller confirms
  }
  return {message:"Card submitted. Your gift card balance is credited after it's approved."};
}

const MIN=1000;
const balanceSql=`SELECT (SELECT COALESCE(SUM(amount),0) FROM gift_card_orders WHERE user_id=$1 AND status='success' AND to_balance)-(SELECT COALESCE(SUM(amount),0) FROM gift_card_withdrawals WHERE user_id=$1 AND status<>'rejected') AS b`;

// kind "wallet" moves instantly; kind "bank" is held as pending until the admin pays or rejects it.
async function withdraw(req,user){
  const b=await body(req),uid=String(user.user_id),kind=b.kind==="wallet"?"wallet":"bank";
  const sec=(await db(`SELECT transaction_pin_hash FROM user_security WHERE user_id=$1`,[uid])).rows[0];
  if(!sec?.transaction_pin_hash||!verifyPassword(String(b.transactionPin||""),sec.transaction_pin_hash))throw new Error("Incorrect or missing Transaction PIN.");
  const amount=Math.round(Number(b.amount)*100)/100,bank=clean(b.bank).slice(0,60),acct=clean(b.accountNumber),name=clean(b.accountName).slice(0,80);
  if(!(amount>0))throw new Error("Enter a valid amount.");
  if(kind==="bank"){
    if(amount<MIN)throw new Error(`Minimum withdrawal is ₦${MIN.toLocaleString("en-NG")}.`);
    if(!bank||!name||!/^\d{10}$/.test(acct))throw new Error("Enter your bank, 10-digit account number and account name.");
  }
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,["gift:"+uid]);
    if(amount>Number((await c.query(balanceSql,[uid])).rows[0].b))throw new Error("Amount is more than your gift card balance.");
    if(kind==="bank"&&(await c.query(`SELECT 1 FROM gift_card_withdrawals WHERE user_id=$1 AND status='pending'`,[uid])).rows.length)throw new Error("You already have a withdrawal waiting to be paid.");
    const id=(await c.query(`INSERT INTO gift_card_withdrawals(user_id,kind,amount,bank,account_number,account_name,status) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,[uid,kind,amount,...(kind==="bank"?[bank,acct,name]:[null,null,null]),kind==="bank"?"pending":"done"])).rows[0].id;
    if(kind==="wallet"){
      const ref="BGC-W"+id;
      await c.query(`INSERT INTO wallets(user_id,balance) VALUES($1,0) ON CONFLICT(user_id) DO NOTHING`,[uid]);
      const w=(await c.query(`UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance`,[amount,uid])).rows[0];
      const t=(await c.query(`INSERT INTO transactions(user_id,type,service,amount,reference,status,date) VALUES($1,'credit','BOLTIV Gift Card',$2,$3,'successful',NOW()) RETURNING id`,[uid,amount,ref])).rows[0];
      await addFinancialLedger(c,{accountType:"customer_wallet",ownerId:uid,direction:"credit",amount,balanceAfter:Number(w.balance),reference:"WALLET-"+ref,transactionId:t.id,category:"gift_card_sale",description:"Gift card balance to wallet"});
    }
    await c.query("COMMIT");
  }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
  return {message:kind==="wallet"?"Moved to your wallet.":"Withdrawal requested. You'll be notified when it's paid."};
}

return {async handle(req,res,path){
  const reply=(c,x)=>(send(res,c,{success:c<400,...x}),true);
  try{
    await ready2;
    if(path==="/api/webhooks/vtugate"){
      const chunks=[];let n=0;for await(const x of req){n+=x.length;if(n>65536)return reply(413,{});chunks.push(x);}
      const raw=Buffer.concat(chunks),want=crypto.createHmac("sha256",KEY).update(raw).digest("hex"),got=String(req.headers["x-vtugate-signature"]||"");
      if(!KEY||got.length!==want.length||!crypto.timingSafeEqual(Buffer.from(got),Buffer.from(want)))return reply(401,{});
      const e=JSON.parse(raw);reply(200,{});
      if(e.event==="giftcard.order.updated")refresh(clean(e.data?.reference)).catch(x=>console.error("GIFT CARD WEBHOOK:",x.message));
      return true;
    }
    if(path==="/api/admin/gift-cards"){
      if(req.method==="GET"){if(!await adminFromToken(req))return reply(401,{message:"Unauthorized."});return reply(200,{settings:await settings(),
        stats:(await db(`SELECT COUNT(*) FILTER(WHERE status='success')::int AS approved,COUNT(*) FILTER(WHERE status='checking')::int AS checking,COALESCE(SUM(amount) FILTER(WHERE status='success'),0) AS volume FROM gift_card_orders`)).rows[0],
        orders:(await db(`SELECT user_id,card_name,face,amount,status,created_at FROM gift_card_orders ORDER BY created_at DESC LIMIT 30`)).rows,pending:(await db(`SELECT id,user_id,amount,bank,account_number,account_name,created_at FROM gift_card_withdrawals WHERE status='pending' ORDER BY created_at`)).rows});}
      const a=await requireAdminCsrf(req);if(!a.success)return reply(a.statusCode||403,a);
      const b=await body(req),margin=Number(b.margin);
      if(b.withdrawalId){
        const status=b.action==="paid"?"paid":b.action==="reject"?"rejected":null;if(!status)return reply(400,{message:"Invalid action."});
        const w=(await db(`UPDATE gift_card_withdrawals SET status=$2,updated_at=NOW() WHERE id=$1 AND status='pending' RETURNING user_id,amount`,[Number(b.withdrawalId),status])).rows[0];
        if(!w)return reply(409,{message:"Already handled."});
        addNotification(w.user_id,status==="paid"?"Withdrawal paid":"Withdrawal rejected",status==="paid"?`₦${Number(w.amount).toLocaleString("en-NG")} was sent to your bank.`:"The money is back in your gift card balance.","transaction")?.catch?.(()=>{});
        return reply(200,{message:"Marked "+status+"."});
      }
      if(!(margin>=0&&margin<=50))return reply(400,{message:"Margin must be 0 to 50%."});
      await db(`INSERT INTO platform_settings(key,value,updated_at) VALUES('gift_cards',$1::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,[JSON.stringify({enabled:b.enabled===true,margin})]);
      return reply(200,{message:"Saved."});
    }
    const user=await userFromToken(req);if(!user)return reply(401,{message:"Please sign in."});
    const rl=rateLimit(req,"giftcard",30,60000);if(!rl.allowed)return rateLimitedResponse(res,rl),true;
    const s=await settings();
    if(path==="/api/giftcards/orders"){const r=await db(`SELECT card_name,face,status,amount,fail_reason,created_at FROM gift_card_orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20`,[String(user.user_id)]);return reply(200,{items:r.rows});}
    if(path==="/api/giftcards/balance"){const uid=String(user.user_id);return reply(200,{balance:Number((await db(balanceSql,[uid])).rows[0].b),min:MIN,withdrawals:(await db(`SELECT kind,amount,status,created_at FROM gift_card_withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10`,[uid])).rows});}
    if(path==="/api/giftcards/withdraw"&&req.method==="POST")return reply(200,await withdraw(req,user));
    if(!s.enabled||!KEY)return reply(503,{message:"BOLTIV Gift Card is currently unavailable."});
    if(path==="/api/giftcards/cards")return reply(200,{items:(await cached("cards","cards")).items.filter(x=>x.gift_card_type===1)});
    if(path==="/api/giftcards/skus"){const b=await body(req);return reply(200,{items:(await cached("s"+Number(b.card_id),"skus",{card_id:Number(b.card_id)})).items.filter(x=>x.gift_card_type===1)});}
    if(path==="/api/giftcards/rate")return reply(200,{amount:(await quote(await body(req),s.margin)).amount});
    if(path==="/api/giftcards/sell"&&req.method==="POST")return reply(200,await sell(req,user));
    return reply(404,{message:"Not found."});
  }catch(e){console.error("GIFT CARD:",e.message);return reply(400,{message:e.message});}
}};
};
