// BOLTIV Wrapped: year-in-review for 1 Oct - 31 Dec (Africa/Lagos) of the year set in admin.
const KEY="wrapped";
const LABEL={airtime:"Airtime",data:"Data",cable:"Cable TV",electricity:"Electricity",exam:"Exam PINs","exam-pin":"Exam PINs",exam_pin:"Exam PINs",international:"International Top-up",sms:"Bulk SMS",card:"BOLTIV Card",link:"BOLTIV Link",business:"Business Manager"};
// Spending = successful debits (including BOLTIV Card payments made by bank transfer) plus Link and
// Business Manager payments. Card withdrawals are taken off card spending, so money cannot be cycled for rank.
const SPEND=`WITH s AS (
 SELECT user_id,LOWER(service) AS service,amount,date AS at FROM transactions
  WHERE type='debit' AND status='successful' AND date>=$1 AND date<$2
 UNION ALL SELECT user_id,'card_withdrawal',amount,date FROM transactions
  WHERE type='credit' AND LOWER(service)='card withdrawal' AND status='successful' AND date>=$1 AND date<$2
 UNION ALL SELECT user_id,'link',amount,created_at FROM link_payments WHERE created_at>=$1 AND created_at<$2
 UNION ALL SELECT user_id,'business',amount,created_at FROM bm_subscription_payments WHERE created_at>=$1 AND created_at<$2)`;
const range=y=>[`${y}-10-01T00:00:00+01:00`,`${y+1}-01-01T00:00:00+01:00`];

function summarise(rows){
  const by={},months={},days=new Set();let total=0,biggest=null,night=0,morning=0,withdrawn=0,count=0;
  for(const r of rows){
    if(r.service==="card_withdrawal"){withdrawn+=Number(r.amount);continue;}
    count++;
    const amount=Number(r.amount),d=new Date(new Date(r.at).getTime()+3600000),h=d.getUTCHours();
    const name=LABEL[r.service]||r.service;
    total+=amount;days.add(d.toISOString().slice(0,10));
    by[name]=by[name]||{name,count:0,total:0};by[name].count++;by[name].total+=amount;
    months[d.getUTCMonth()]=(months[d.getUTCMonth()]||0)+amount;
    if(!biggest||amount>biggest.amount)biggest={amount,name};
    if(h>=22||h<5)night++;else if(h<9)morning++;
  }
  const card=by[LABEL.card];
  if(card){const off=Math.min(withdrawn,card.total);card.total-=off;total-=off;}
  const services=Object.values(by).sort((a,b)=>b.count-a.count||b.total-a.total);
  const top=Object.entries(months).sort((a,b)=>b[1]-a[1])[0];
  return{total,count,services,biggest,activeDays:days.size,
    topMonth:top?["January","February","March","April","May","June","July","August","September","October","November","December"][top[0]]:null,
    nightShare:count?night/count:0,morningShare:count?morning/count:0};
}
function personality(s){
  if(!s.count)return{title:"The Fresh Start",text:"Your BOLTIV story is waiting for its first page."};
  if(s.nightShare>=.35)return{title:"The Night Owl",text:"When the city sleeps, you are still topping up."};
  if(s.services.length>=4)return{title:"The All-Rounder",text:"One app, many needs, all handled."};
  if(s.morningShare>=.4)return{title:"The Early Bird",text:"Sorted before most people have had breakfast."};
  const m={"BOLTIV Card":["The Global Spender","The whole internet is your market."],Data:["The Data Champion","Buffering is not in your dictionary."],Airtime:["The Talk Master","Your line never goes quiet."],Electricity:["The Light Keeper","Darkness does not stand a chance."],"Cable TV":["The Entertainment Boss","You never miss the match."],"Exam PINs":["The Scholar","Results matter to you."],"BOLTIV Link":["The Brand Builder","You put your business online."],"Business Manager":["The Operator","You run things properly."]}[s.services[0].name];
  return m?{title:m[0],text:m[1]}:{title:"The Go-Getter",text:"You get things done with BOLTIV."};
}
function achievements(s,rank){
  return[["First Move","Made your first purchase",s.count>=1],["Regular","10 successful purchases",s.count>=10],["Power User","50 successful purchases",s.count>=50],
    ["Explorer","Used 3 or more services",s.services.length>=3],["Consistent","Active on 20 different days",s.activeDays>=20],["Heavyweight","Spent ₦100,000 or more",s.total>=100000],
    ["Top 10%","Among the highest spenders",!!rank&&rank.total>=10&&rank.position<=Math.ceil(rank.total*.1)]].filter(a=>a[2]).map(a=>({title:a[0],text:a[1]}));
}

module.exports=function createWrapped({db,send,body,userFromToken,getPlatformSetting,adminFromToken,requireAdminCsrf}){
  const cache={};
  async function config(){const v=await getPlatformSetting(KEY,null)||{};return{enabled:v.enabled===true,year:Number(v.year)||2026};}
  async function board(year){
    const c=cache[year];if(c&&Date.now()-c.at<300000)return c.rows;
    const r=await db(`${SPEND} SELECT s.user_id,COALESCE(SUM(s.amount) FILTER (WHERE s.service NOT IN ('card','card_withdrawal')),0)
      +GREATEST(COALESCE(SUM(CASE s.service WHEN 'card' THEN s.amount WHEN 'card_withdrawal' THEN -s.amount END),0),0) AS total FROM s JOIN users u ON u.user_id=s.user_id AND u.status='active' GROUP BY s.user_id`,range(year));
    cache[year]={at:Date.now(),rows:r.rows};return r.rows;
  }
  const members=async()=>Number((await db(`SELECT COUNT(*) AS n FROM users`)).rows[0].n);
  async function handle(req,res,path){
    try{
      if(path==="/api/admin/wrapped"){
        if(req.method==="POST"){
          const a=await requireAdminCsrf(req);if(!a.success)return send(res,a.statusCode,a);
          const b=await body(req),year=Number(b.year);
          if(!Number.isInteger(year)||year<2026||year>2100)return send(res,400,{success:false,message:"Enter a year from 2026."});
          await db(`INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=$2::jsonb,updated_at=NOW()`,[KEY,JSON.stringify({enabled:b.enabled===true,year})]);
        }else if(!await adminFromToken(req))return send(res,401,{success:false,message:"Unauthorized."});
        const s=await config();
        return send(res,200,{success:true,settings:s,spenders:(await board(s.year)).length,members:await members()});
      }
      if(req.method!=="GET")return send(res,405,{success:false,message:"Method not allowed."});
      const user=await userFromToken(req);
      if(!user)return send(res,401,{success:false,message:"Please sign in."});
      const s=await config();
      if(path==="/api/wrapped/status")return send(res,200,{success:true,...s});
      if(!s.enabled)return send(res,404,{success:false,message:"Wrapped is not available right now."});
      // Only ever the signed-in user's rows; no id is accepted from the request.
      const mine=await db(`${SPEND} SELECT service,amount,at FROM s WHERE user_id=$3`,[...range(s.year),user.user_id]);
      const stats=summarise(mine.rows);
      const users=await members();let rank=null,peers=null;
      if(stats.count){
        const others=(await board(s.year)).filter(r=>String(r.user_id)!==String(user.user_id));
        rank={position:1+others.filter(r=>Number(r.total)>stats.total+0.001).length,total:users};peers={position:rank.position,total:others.length+1};
      }
      return send(res,200,{success:true,year:s.year,members:users,final:Date.now()>=Date.parse(range(s.year)[1]),name:String(user.name||"").trim().split(/\s+/)[0]||"there",stats,rank,personality:personality(stats),achievements:achievements(stats,peers)});
    }catch(e){console.error("WRAPPED ERROR:",e&&e.message);return send(res,500,{success:false,message:"Could not load Wrapped. Try again shortly."});}
  }
  return{handle};
};
module.exports.summarise=summarise;
