// BOLTIV Invitations. Off by default; only tester emails can use it until the admin turns it on.
const crypto=require("node:crypto");
module.exports=function(d){
const {db,send,body,clean,userFromToken,getPlatformSetting,rateLimit,rateLimitedResponse,adminFromToken,requireAdminCsrf,pool,addFinancialLedger}=d;
const API=process.env.PUBLIC_API_URL||"https://boltiv-production.up.railway.app",SITE="https://boltiv.ng";
const ready=(async()=>{
  await db(`CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY,user_id TEXT UNIQUE NOT NULL,slug TEXT UNIQUE NOT NULL,data JSONB NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`);
  await db(`CREATE TABLE IF NOT EXISTS invitation_photos(id TEXT PRIMARY KEY,invitation_id TEXT NOT NULL,mime TEXT NOT NULL,bytes BYTEA NOT NULL)`);
  await db(`CREATE TABLE IF NOT EXISTS invitation_rsvps(code TEXT PRIMARY KEY,invitation_id TEXT NOT NULL,name TEXT NOT NULL,coming BOOLEAN NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`);
  await db(`CREATE UNIQUE INDEX IF NOT EXISTS invitation_rsvp_name ON invitation_rsvps(invitation_id,lower(name))`);
  await db(`ALTER TABLE invitations ADD COLUMN IF NOT EXISTS plan TEXT, ADD COLUMN IF NOT EXISTS handle TEXT UNIQUE, ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ`);
  await db(`ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_user_id_key`);
})();
const settings=async()=>({enabled:false,testers:[],standard:3000,premium:5000,chargeTesters:false,...(await getPlatformSetting("invitations",{}))});
const id=n=>crypto.randomBytes(n).toString("hex");
const imgUrl=x=>`${API}/api/invitations/img?id=${x}`;
async function isTester(userId,s){
  const r=await db(`SELECT email FROM users WHERE user_id=$1`,[String(userId)]);
  return s.testers.includes(String(r.rows[0]?.email||"").trim().toLowerCase());
}
async function open(userId){const s=await settings();return s.enabled||isTester(userId,s);}
// Guests can see an invitation once it is published (testers can always preview theirs), until 90 days after the wedding.
async function live(inv){
  if(!inv||!await open(inv.user_id))return false;
  if(!inv.plan)return isTester(inv.user_id,await settings());
  const end=Math.min(Date.parse(inv.data.date)+91*864e5||Infinity,new Date(inv.paid_at).getTime()+366*864e5);
  return Date.now()<end;
}
const RESERVED=new Set(["www","api","app","admin","mail","invite","invitations","boltiv","link","pay","support","help","blog","cdn","static","login","dashboard","account"]);
// Free alternatives when a link name is taken: city, wedding date, "weds", year, then a number.
async function suggest(uid,taken,plan,invId){
  const data=(await db(`SELECT data FROM invitations WHERE user_id=$1 AND id=$2`,[uid,invId])).rows[0]?.data||{};
  const slug=v=>String(v||"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
  const base=slug(taken).slice(0,28).replace(/-+$/,""),d=new Date(data.date);
  const day=isNaN(d)?"":d.getUTCDate()+d.toLocaleString("en-GB",{month:"short",timeZone:"UTC"}).slice(0,3).toLowerCase();
  const ideas=[slug(String(data.city||"").split(",")[0]),day,isNaN(d)?"":d.getUTCFullYear(),2,3,4].filter(Boolean).map(x=>`${base}-${x}`);
  if(base.includes("-and-"))ideas.splice(2,0,base.replace("-and-","-weds-"));
  const out=[];
  const linkTable=plan==="premium"&&(await db(`SELECT to_regclass('link_usernames') AS t`)).rows[0].t;
  for(const x of ideas){
    if(out.length===3)break;
    if(x.length>40||x===taken)continue;
    if((await db(`SELECT 1 FROM invitations WHERE handle=$1`,[x])).rows[0])continue;
    if(linkTable&&(await db(`SELECT 1 FROM link_usernames WHERE username=$1`,[x])).rows[0])continue;
    out.push(x);
  }
  return out;
}
async function publish(uid,plan,handle,invId){
  const s=await settings(),free=!s.chargeTesters&&await isTester(uid,s),c=await pool.connect();
  const stop=(message,code=400)=>{throw Object.assign(new Error(message),{http:code});};
  try{
    await c.query("BEGIN");
    const inv=(await c.query(`SELECT * FROM invitations WHERE user_id=$1 AND id=$2 FOR UPDATE`,[uid,invId])).rows[0];
    if(!inv)stop("Create your invitation first.");
    if(inv.plan===plan||inv.plan==="premium")stop("Your invitation is already published.");
    const name=inv.handle||String(handle||"").trim().toLowerCase();
    if(!/^[a-z0-9](-?[a-z0-9]){2,39}$/.test(name)||RESERVED.has(name))stop("Use 3 to 40 letters, numbers or single hyphens, and choose a different name if it is reserved.");
    if((await c.query(`SELECT 1 FROM invitations WHERE handle=$1 AND id<>$2`,[name,inv.id])).rows[0])stop("That name is taken. Choose another.",409);
    if(plan==="premium"){
      const linkTable=(await c.query(`SELECT to_regclass('link_usernames') AS t`)).rows[0].t;
      if(linkTable&&(await c.query(`SELECT 1 FROM link_usernames WHERE username=$1`,[name])).rows[0])stop("That name belongs to a website. Choose another.",409);
    }
    const due=free?0:Math.max(0,Number(s[plan])-(inv.plan?Number(s[inv.plan]):0));
    if(due>0){
      const w=await c.query(`UPDATE wallets SET balance=balance-$1,updated_at=NOW() WHERE user_id=$2 AND balance>=$1 RETURNING balance`,[due,uid]);
      if(!w.rows[0])stop("Insufficient wallet balance. Fund your wallet and try again.");
      await addFinancialLedger(c,{accountType:"customer_wallet",ownerId:uid,direction:"debit",amount:-due,balanceAfter:Number(w.rows[0].balance),reference:`WALLET-INV-${id(8).toUpperCase()}`,category:"invitation",description:`BOLTIV Invitation (${plan})`,metadata:{invitation:inv.id}});
    }
    await c.query(`UPDATE invitations SET plan=$2,handle=$3,paid_at=COALESCE(paid_at,NOW()) WHERE id=$1`,[inv.id,plan,name]);
    await c.query("COMMIT");
    return {plan,handle:name,charged:due};
  }catch(e){await c.query("ROLLBACK");if(e.code==="23505")stop("That name is taken. Choose another.",409);throw e;}
  finally{c.release();}
}
const bySlug=async slug=>(await db(`SELECT * FROM invitations WHERE slug=$1`,[clean(slug)])).rows[0];
function sanitize(x,own){
  const out={},text=(k,n)=>{out[k]=String(x?.[k]??"").slice(0,n);};
  ["n1","n2","venue","city","aso"].forEach(k=>text(k,80));["intro","about","bye","asoNote","thanks"].forEach(k=>text(k,400));
  text("date",10);text("at",5);text("list",8000);
  for(const k of ["style","theme","font"])out[k]=Number.isInteger(x?.[k])&&x[k]>=0&&x[k]<10?x[k]:0;
  out.after=x?.after===true;
  out.type=["wedding","birthday","naming","graduation","anniversary","other"].includes(x?.type)?x.type:"wedding";
  for(const [k,max] of [["photos",8],["asoPics",4]])out[k]=(Array.isArray(x?.[k])?x[k]:[]).filter(u=>own.has(u)).slice(0,max);
  return out;
}
return {async handle(req,res,path){
  const reply=(c,x)=>(send(res,c,{success:c<400,...x}),true);
  try{
    await ready;
    const q=new URL(req.url,API).searchParams;
    if(path==="/api/admin/invitations"){
      if(req.method==="GET"){
        if(!await adminFromToken(req))return reply(401,{message:"Unauthorized."});
        return reply(200,{settings:await settings(),stats:(await db(`SELECT (SELECT COUNT(*)::int FROM invitations) AS invitations,(SELECT COUNT(*)::int FROM invitation_rsvps) AS replies`)).rows[0]});
      }
      const a=await requireAdminCsrf(req);if(!a.success)return reply(a.statusCode||403,a);
      const b=await body(req);
      if(b.action==="find"){
        const term=String(b.term||"").trim().toLowerCase();
        if(!term)return reply(400,{message:"Enter a link name or account email."});
        const items=(await db(`SELECT i.id,i.handle,i.plan,i.data->>'n1' AS n1,i.data->>'n2' AS n2,i.data->>'type' AS type,i.data->>'date' AS date FROM invitations i LEFT JOIN users u ON u.user_id=i.user_id WHERE i.handle=$1 OR LOWER(u.email)=$1 ORDER BY i.created_at DESC LIMIT 20`,[term])).rows;
        return reply(200,{items});
      }
      if(b.action==="rename"){
        const n1=String(b.n1||"").trim().slice(0,80),n2=String(b.n2||"").trim().slice(0,80);
        if(!n1)return reply(400,{message:"The first name cannot be empty."});
        const r=await db(`UPDATE invitations SET data=data||jsonb_build_object('n1',$2::text,'n2',$3::text) WHERE id=$1 RETURNING id`,[clean(b.id),n1,n2]);
        if(!r.rows[0])return reply(404,{message:"Invitation not found."});
        console.log("ADMIN INVITATION RENAME:",r.rows[0].id);
        return reply(200,{message:"Names updated."});
      }
      const testers=String(b.testers||"").toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0,20);
      await db(`INSERT INTO platform_settings(key,value,updated_at) VALUES('invitations',$1::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,[JSON.stringify({enabled:b.enabled===true,testers,chargeTesters:b.chargeTesters===true,standard:Math.max(0,Math.round(Number(b.standard)||0)),premium:Math.max(0,Math.round(Number(b.premium)||0))})]);
      return reply(200,{message:"Invitation settings saved."});
    }
    const rl=rateLimit(req,"invitations",240,60000);if(!rl.allowed)return rateLimitedResponse(res,rl),true;
    if(path==="/api/invitations/img"){
      const p=(await db(`SELECT mime,bytes FROM invitation_photos WHERE id=$1`,[clean(q.get("id"))])).rows[0];
      if(!p)return reply(404,{});
      res.writeHead(200,{"Content-Type":p.mime,"Cache-Control":"public,max-age=31536000,immutable","Cross-Origin-Resource-Policy":"cross-origin","X-Content-Type-Options":"nosniff"});res.end(p.bytes);return true;
    }
    if(path==="/api/invitations/share"||path==="/api/invitations/public"){
      const inv=q.get("h")?(await db(`SELECT * FROM invitations WHERE handle=$1`,[clean(q.get("h"))])).rows[0]:await bySlug(q.get("s"));
      if(!await live(inv))return reply(404,{message:"This invitation is not available."});
      const {list,...data}=inv.data;
      if(path.endsWith("public"))return reply(200,{data:{...data,after:inv.plan==="standard"?false:data.after},slug:inv.slug});
      const esc=v=>String(v).replace(/[&<>"']/g,c=>`&#${c.charCodeAt(0)};`);
      const to=`${SITE}/invite.html?i=${inv.slug}&g=${encodeURIComponent(String(q.get("g")||"").slice(0,60))}`;
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":`default-src 'none'; style-src 'unsafe-inline'; frame-src ${SITE}`});
      res.end(`<!doctype html><meta charset="utf-8"><title>Invitation</title><meta property="og:title" content="${esc(["wedding","anniversary",undefined].includes(data.type)&&data.n2?data.n1+" & "+data.n2:data.n1)}: you are invited"><meta property="og:description" content="${esc(data.date)}, ${esc(data.venue)}. Tap to open your invitation."><meta property="og:image" content="${esc(data.photos[0]||SITE+"/boltiv-share.png")}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style><iframe src="${esc(to)}" title="Invitation" allow="clipboard-write"></iframe>`);
      return true;
    }
    if(path==="/api/invitations/rsvp"&&req.method==="POST"){
      const b=await body(req),inv=await bySlug(b.slug),name=String(b.name||"").trim().slice(0,60);
      if(!await live(inv))return reply(404,{message:"This invitation is not available."});
      if(!name)return reply(400,{message:"Enter your name."});
      const n=(await db(`SELECT COUNT(*)::int AS n FROM invitation_rsvps WHERE invitation_id=$1`,[inv.id])).rows[0].n;
      if(n>=2000)return reply(400,{message:"Replies are full."});
      // A second reply under the same name is refused so nobody can overwrite it or fetch that guest's pass.
      const r=await db(`INSERT INTO invitation_rsvps(code,invitation_id,name,coming) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING code`,[id(4).toUpperCase(),inv.id,name,b.coming===true]);
      if(!r.rows[0])return reply(409,{message:"A reply with this name already exists. Contact the host to change it."});
      return reply(200,{code:inv.plan==="standard"?null:r.rows[0].code});
    }
    const user=await userFromToken(req);
    if(!user)return reply(401,{message:"Please log in."});
    const uid=String(user.user_id);
    if(path==="/api/invitations/status")return reply(200,{available:await open(uid)});
    if(!await open(uid))return reply(503,{message:"BOLTIV Invitations is coming soon."});
    if(path==="/api/invitations/list"){
      const s=await settings();
      const items=(await db(`SELECT id,plan,handle,data->>'n1' AS n1,data->>'n2' AS n2,data->>'date' AS date,data->>'type' AS type,data->'photos'->>0 AS photo FROM invitations WHERE user_id=$1 ORDER BY created_at DESC`,[uid])).rows;
      return reply(200,{items,prices:{standard:s.standard,premium:s.premium}});
    }
    const b=req.method==="POST"?await body(req):{};
    if(path==="/api/invitations/new"&&req.method==="POST"){
      const drafts=(await db(`SELECT COUNT(*)::int AS n FROM invitations WHERE user_id=$1 AND plan IS NULL`,[uid])).rows[0].n;
      if(drafts>=5)return reply(400,{message:"You have 5 unpublished invitations. Continue one of those first."});
      const row=(await db(`INSERT INTO invitations(id,user_id,slug,data) VALUES($1,$2,$3,'{}') RETURNING id`,[id(12),uid,id(5)])).rows[0];
      return reply(200,{id:row.id});
    }
    const invId=clean(b.id||q.get("id"));
    const inv=(await db(`SELECT * FROM invitations WHERE user_id=$1 AND id=$2`,[uid,invId])).rows[0];
    if(!inv)return reply(404,{message:"Invitation not found. Open it again from My invitations."});
    if(path==="/api/invitations/mine"){
      const replies=inv?(await db(`SELECT name,coming,code FROM invitation_rsvps WHERE invitation_id=$1 ORDER BY created_at DESC`,[inv.id])).rows:[];
      const s=await settings();
      return reply(200,{slug:inv?.slug||null,data:inv?.data||null,replies,plan:inv?.plan||null,handle:inv?.handle||null,prices:{standard:s.standard,premium:s.premium},free:!s.chargeTesters&&await isTester(uid,s)});
    }
    if(req.method!=="POST")return reply(404,{});
    if(path==="/api/invitations/publish"){
      if(!["standard","premium"].includes(b.plan))return reply(400,{message:"Choose a plan."});
      try{return reply(200,await publish(uid,b.plan,b.handle,inv.id));}
      catch(e){
        if(e.http!==409)throw e;
        return reply(409,{message:e.message,suggestions:await suggest(uid,String(b.handle||"").trim().toLowerCase(),b.plan,inv.id)});
      }
    }
    if(path==="/api/invitations/photo"){
      const m=/^data:(image\/jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data||""));
      if(!m||m[2].length>700000)return reply(400,{message:"Photo is too large or not supported."});
      const n=(await db(`SELECT COUNT(*)::int AS n FROM invitation_photos WHERE invitation_id=$1`,[inv.id])).rows[0].n;
      if(n>=24)return reply(400,{message:"Photo limit reached."});
      const pid=id(16);await db(`INSERT INTO invitation_photos(id,invitation_id,mime,bytes) VALUES($1,$2,$3,$4)`,[pid,inv.id,m[1],Buffer.from(m[2],"base64")]);
      return reply(200,{url:imgUrl(pid)});
    }
    if(path==="/api/invitations/save"){
      const own=new Set((await db(`SELECT id FROM invitation_photos WHERE invitation_id=$1`,[inv.id])).rows.map(r=>imgUrl(r.id)));
      const data=sanitize(b.data,own),used=[...data.photos,...data.asoPics].map(u=>u.split("id=")[1]);
      // Once published, names and event type are fixed so a paid invitation cannot be reused for another event.
      // The check is inside the UPDATE so a publish happening at the same moment cannot slip past it.
      await db(`UPDATE invitations SET data=CASE WHEN plan IS NULL THEN $2::jsonb ELSE $2::jsonb || jsonb_build_object('n1',data->'n1','n2',data->'n2','type',COALESCE(data->'type','"wedding"'::jsonb)) END WHERE id=$1`,[inv.id,JSON.stringify(data)]);
      await db(`DELETE FROM invitation_photos WHERE invitation_id=$1 AND NOT(id=ANY($2::text[]))`,[inv.id,used]);
      return reply(200,{slug:inv.slug});
    }
    return reply(404,{message:"Not found."});
  }catch(e){if(e.http)return reply(e.http,{message:e.message});console.error("INVITATIONS ERROR:",e.message);return reply(500,{message:"Something went wrong. Please try again."});}
}};
};
