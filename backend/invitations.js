// BOLTIV Invitations. Off by default; only tester emails can use it until the admin turns it on.
const crypto=require("node:crypto");
module.exports=function(d){
const {db,send,body,clean,userFromToken,getPlatformSetting,rateLimit,rateLimitedResponse,adminFromToken,requireAdminCsrf}=d;
const API=process.env.PUBLIC_API_URL||"https://boltiv-production.up.railway.app",SITE="https://boltiv.ng";
const ready=(async()=>{
  await db(`CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY,user_id TEXT UNIQUE NOT NULL,slug TEXT UNIQUE NOT NULL,data JSONB NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`);
  await db(`CREATE TABLE IF NOT EXISTS invitation_photos(id TEXT PRIMARY KEY,invitation_id TEXT NOT NULL,mime TEXT NOT NULL,bytes BYTEA NOT NULL)`);
  await db(`CREATE TABLE IF NOT EXISTS invitation_rsvps(code TEXT PRIMARY KEY,invitation_id TEXT NOT NULL,name TEXT NOT NULL,coming BOOLEAN NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`);
  await db(`CREATE UNIQUE INDEX IF NOT EXISTS invitation_rsvp_name ON invitation_rsvps(invitation_id,lower(name))`);
})();
const settings=async()=>({enabled:false,testers:[],...(await getPlatformSetting("invitations",{}))});
const id=n=>crypto.randomBytes(n).toString("hex");
const imgUrl=x=>`${API}/api/invitations/img?id=${x}`;
async function open(userId){
  const s=await settings();if(s.enabled)return true;
  const r=await db(`SELECT email FROM users WHERE user_id=$1`,[String(userId)]);
  return s.testers.includes(String(r.rows[0]?.email||"").trim().toLowerCase());
}
const bySlug=async slug=>(await db(`SELECT * FROM invitations WHERE slug=$1`,[clean(slug)])).rows[0];
function sanitize(x,own){
  const out={},text=(k,n)=>{out[k]=String(x?.[k]??"").slice(0,n);};
  ["n1","n2","venue","city","aso"].forEach(k=>text(k,80));["intro","about","bye","asoNote","thanks"].forEach(k=>text(k,400));
  text("date",10);text("at",5);text("list",8000);
  for(const k of ["style","theme","font"])out[k]=Number.isInteger(x?.[k])&&x[k]>=0&&x[k]<10?x[k]:0;
  out.after=x?.after===true;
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
      const b=await body(req),testers=String(b.testers||"").toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0,20);
      await db(`INSERT INTO platform_settings(key,value,updated_at) VALUES('invitations',$1::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,[JSON.stringify({enabled:b.enabled===true,testers})]);
      return reply(200,{message:"Invitation settings saved."});
    }
    const rl=rateLimit(req,"invitations",240,60000);if(!rl.allowed)return rateLimitedResponse(res,rl),true;
    if(path==="/api/invitations/img"){
      const p=(await db(`SELECT mime,bytes FROM invitation_photos WHERE id=$1`,[clean(q.get("id"))])).rows[0];
      if(!p)return reply(404,{});
      res.writeHead(200,{"Content-Type":p.mime,"Cache-Control":"public,max-age=31536000,immutable","Cross-Origin-Resource-Policy":"cross-origin","X-Content-Type-Options":"nosniff"});res.end(p.bytes);return true;
    }
    if(path==="/api/invitations/share"||path==="/api/invitations/public"){
      const inv=await bySlug(q.get("s"));
      if(!inv||!await open(inv.user_id))return reply(404,{message:"This invitation is not available."});
      const {list,...data}=inv.data;
      if(path.endsWith("public"))return reply(200,{data});
      const esc=v=>String(v).replace(/[&<>"']/g,c=>`&#${c.charCodeAt(0)};`);
      const to=`${SITE}/invite.html?i=${inv.slug}&g=${encodeURIComponent(String(q.get("g")||"").slice(0,60))}`;
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
      res.end(`<!doctype html><meta charset="utf-8"><title>Invitation</title><meta property="og:title" content="${esc(data.n1)} &amp; ${esc(data.n2)} are getting married"><meta property="og:description" content="${esc(data.date)}, ${esc(data.venue)}. Tap to open your invitation."><meta property="og:image" content="${esc(data.photos[0]||SITE+"/boltiv-share.png")}"><meta http-equiv="refresh" content="0;url=${esc(to)}"><a href="${esc(to)}">Open invitation</a>`);
      return true;
    }
    if(path==="/api/invitations/rsvp"&&req.method==="POST"){
      const b=await body(req),inv=await bySlug(b.slug),name=String(b.name||"").trim().slice(0,60);
      if(!inv||!await open(inv.user_id))return reply(404,{message:"This invitation is not available."});
      if(!name)return reply(400,{message:"Enter your name."});
      const n=(await db(`SELECT COUNT(*)::int AS n FROM invitation_rsvps WHERE invitation_id=$1`,[inv.id])).rows[0].n;
      if(n>=2000)return reply(400,{message:"Replies are full."});
      // A second reply under the same name is refused so nobody can overwrite it or fetch that guest's pass.
      const r=await db(`INSERT INTO invitation_rsvps(code,invitation_id,name,coming) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING code`,[id(4).toUpperCase(),inv.id,name,b.coming===true]);
      if(!r.rows[0])return reply(409,{message:"A reply with this name already exists. Contact the host to change it."});
      return reply(200,{code:r.rows[0].code});
    }
    const user=await userFromToken(req);
    if(!user)return reply(401,{message:"Please log in."});
    const uid=String(user.user_id);
    if(path==="/api/invitations/status")return reply(200,{available:await open(uid)});
    if(!await open(uid))return reply(503,{message:"BOLTIV Invitations is coming soon."});
    let inv=(await db(`SELECT * FROM invitations WHERE user_id=$1`,[uid])).rows[0];
    if(path==="/api/invitations/mine"){
      const replies=inv?(await db(`SELECT name,coming,code FROM invitation_rsvps WHERE invitation_id=$1 ORDER BY created_at DESC`,[inv.id])).rows:[];
      return reply(200,{slug:inv?.slug||null,data:inv?.data||null,replies});
    }
    if(req.method!=="POST")return reply(404,{});
    const b=await body(req);
    if(!inv)inv=(await db(`INSERT INTO invitations(id,user_id,slug,data) VALUES($1,$2,$3,'{}') ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id RETURNING *`,[id(12),uid,id(5)])).rows[0];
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
      await db(`UPDATE invitations SET data=$2::jsonb WHERE id=$1`,[inv.id,JSON.stringify(data)]);
      await db(`DELETE FROM invitation_photos WHERE invitation_id=$1 AND NOT(id=ANY($2::text[]))`,[inv.id,used]);
      return reply(200,{slug:inv.slug});
    }
    return reply(404,{message:"Not found."});
  }catch(e){console.error("INVITATIONS ERROR:",e.message);return reply(500,{message:"Something went wrong. Please try again."});}
}};
};
