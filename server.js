'use strict';
const express=require('express'),Database=require('better-sqlite3'),crypto=require('crypto');
const PORT=process.env.PORT||3000,PRINTER_KEY=process.env.PRINTER_KEY||'',TZN=process.env.SHOP_TZ||'Asia/Dubai';
const EXPIRE=30*60*1000,A='ABCDEFGHJKMNPQRSTUVWXYZ23456789',OPEN=['New','Preparing','Ready'],FLOW=['New','Preparing','Ready','Paid'];
const db=new Database(process.env.DB_FILE||'shop.db');db.pragma('journal_mode=WAL');
db.exec(`create table if not exists users(id integer primary key,name text unique,role text,hash text,salt text,active integer default 1);
create table if not exists sessions(token text primary key,uid integer,exp integer);
create table if not exists products(id integer primary key,name text,cat text,price real,stock integer,sold integer default 0,emoji text default '',img text default '',choice integer default 0);
create table if not exists cats(cat text primary key,code text);
create table if not exists orders(id integer primary key,code text,t integer,status text,cancel_req integer default 0,cancel_by text,paid_by text,device text,printed integer default 0);
create table if not exists items(oid integer,pid integer,name text,cat text,ccode text,price real,qty integer);`);
const rnd=n=>Array.from({length:n},()=>A[crypto.randomInt(A.length)]).join('');
const hash=(pw,s)=>crypto.scryptSync(pw,s,64).toString('hex');
const mkUser=(name,pw,role)=>{const s=crypto.randomBytes(16).toString('hex');return db.prepare('insert into users(name,role,hash,salt) values(?,?,?,?)').run(name,role,hash(pw,s),s)};
if(!db.prepare(`select 1 from users where role='admin'`).get()){const pw=process.env.ADMIN_PASSWORD;
 if(!pw||pw.length<8){console.error('First start: set ADMIN_PASSWORD (8+ characters). ADMIN_USER is optional (default: admin).');process.exit(1)}
 mkUser(process.env.ADMIN_USER||'admin',pw,'admin');console.log('Administrator account created.')}
function ccode(cat){let r=db.prepare('select code from cats where cat=?').get(cat);if(r)return r.code;let c;do c=rnd(3);while(db.prepare('select 1 from cats where code=?').get(c));db.prepare('insert into cats values(?,?)').run(cat,c);return c}
const restock=id=>{for(const i of db.prepare('select pid,qty from items where oid=?').all(id))db.prepare('update products set stock=stock+? where id=?').run(i.qty,i.pid)};
const withItems=o=>({...o,items:db.prepare('select pid,name,cat,ccode,price,qty from items where oid=?').all(o.id)});
const COLS='id,code,t,status,cancel_req,cancel_by,paid_by,printed';
const app=express();app.set('trust proxy',1);app.use(express.json({limit:'1mb'}));
app.use((req,res,next)=>{res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});next()});
const ck=(req,n)=>((req.headers.cookie||'').split('; ').find(c=>c.startsWith(n+'='))||'').slice(n.length+1);
app.use((req,res,next)=>{const t=ck(req,'sid');if(t)req.user=db.prepare('select u.id,u.name,u.role from sessions s join users u on u.id=s.uid where s.token=? and s.exp>? and u.active=1').get(t,Date.now());next()});
const need=r=>(req,res,next)=>!req.user?res.status(401).json({error:'Login required'}):(r==='admin'&&req.user.role!=='admin')?res.status(403).json({error:'Administrator only'}):next();
const hits=new Map(),limit=(n,ms)=>(req,res,next)=>{const k=req.ip+req.path,now=Date.now(),a=(hits.get(k)||[]).filter(t=>now-t<ms);a.push(now);hits.set(k,a);a.length>n?res.status(429).json({error:'Too many requests, try again shortly'}):next()};
const tx=(res,fn)=>{try{res.json(db.transaction(fn)()||{ok:true})}catch(e){res.status(400).json({error:e.message})}};
const getO=id=>{const o=db.prepare('select * from orders where id=?').get(+id);if(!o)throw new Error('Order not found');return o};

// ---- auth
app.post('/api/login',limit(10,60000),(req,res)=>{const{name,password}=req.body||{},u=db.prepare('select * from users where name=? and active=1').get(String(name||''));
 const ok=u&&crypto.timingSafeEqual(Buffer.from(hash(String(password||''),u.salt),'hex'),Buffer.from(u.hash,'hex'));
 if(!ok)return res.status(401).json({error:'Wrong name or password'});
 const t=crypto.randomBytes(32).toString('hex');db.prepare('insert into sessions values(?,?,?)').run(t,u.id,Date.now()+12*36e5);
 res.set('Set-Cookie',`sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.secure?'; Secure':''}`);res.json({name:u.name,role:u.role})});
app.post('/api/logout',(req,res)=>{db.prepare('delete from sessions where token=?').run(ck(req,'sid'));res.set('Set-Cookie','sid=; Max-Age=0; Path=/');res.json({ok:true})});
app.get('/api/me',(req,res)=>res.json(req.user?{name:req.user.name,role:req.user.role}:{}));

// ---- public: catalogue and ordering
app.get('/api/products',(req,res)=>res.json(db.prepare('select id,name,cat,price,stock,sold,emoji,img,choice from products order by cat,name').all()));
app.post('/api/orders',limit(20,60000),(req,res)=>{const items=Array.isArray(req.body.items)?req.body.items:[],dev=String(req.body.device||req.ip).slice(0,64);
 if(!items.length||items.length>30)return res.status(400).json({error:'Empty or oversized order'});
 tx(res,()=>{if(db.prepare(`select count(*) c from orders where device=? and status in ('New','Preparing','Ready')`).get(dev).c>=5)throw new Error('Too many open orders from this device. Please see the counter.');
  const used=new Set(db.prepare(`select code from orders where status in ('New','Preparing','Ready')`).all().map(o=>o.code));let code;do code=rnd(5);while(used.has(code));
  const id=db.prepare('insert into orders(code,t,status,device) values(?,?,?,?)').run(code,Date.now(),'New',dev).lastInsertRowid;const lines=[];
  for(const it of items){const q=Math.floor(+it.qty),p=db.prepare('select * from products where id=?').get(+it.id);
   if(!p||!(q>0)||q>20)throw new Error('Invalid item in order');
   if(db.prepare('update products set stock=stock-? where id=? and stock>=?').run(q,p.id,q).changes!==1)throw new Error(p.name+' is out of stock');
   const cc=ccode(p.cat);db.prepare('insert into items values(?,?,?,?,?,?,?)').run(id,p.id,p.name,p.cat,cc,p.price,q);lines.push({name:p.name,ccode:cc,price:p.price,qty:q})}
  return{id,code,items:lines}})});
app.get('/api/orders/:code/status',limit(60,60000),(req,res)=>{const o=db.prepare('select status from orders where code=? order by id desc limit 1').get(String(req.params.code).toUpperCase());o?res.json(o):res.status(404).json({error:'Not found'})});

// ---- staff and admin: orders
app.get('/api/orders',need('staff'),(req,res)=>res.json(db.prepare(`select ${COLS} from orders where status in ('New','Preparing','Ready') or t>? order by cancel_req desc,t desc limit 200`).all(Date.now()-864e5).map(withItems)));
app.post('/api/orders/:id/advance',need('staff'),(req,res)=>tx(res,()=>{const o=getO(req.params.id),i=FLOW.indexOf(o.status);if(i<0||i>=3)throw new Error('This order cannot be advanced');const n=FLOW[i+1];
 db.prepare('update orders set status=?,paid_by=?,cancel_req=0 where id=?').run(n,n==='Paid'?req.user.name:o.paid_by,o.id);
 if(n==='Paid')for(const t of db.prepare('select pid,qty from items where oid=?').all(o.id))db.prepare('update products set sold=sold+? where id=?').run(t.qty,t.pid)}));
app.post('/api/orders/:id/request-cancel',need('staff'),(req,res)=>tx(res,()=>{const o=getO(req.params.id);if(!OPEN.includes(o.status))throw new Error('Order is not open');db.prepare('update orders set cancel_req=1,cancel_by=? where id=?').run(req.user.name,o.id)}));
app.post('/api/orders/:id/reprint',need('staff'),(req,res)=>tx(res,()=>{db.prepare('update orders set printed=0 where id=?').run(getO(req.params.id).id)}));
app.post('/api/orders/:id/cancel',need('admin'),(req,res)=>tx(res,()=>{const o=getO(req.params.id);if(!OPEN.includes(o.status))throw new Error('Order is not open');restock(o.id);db.prepare(`update orders set status='Cancelled',cancel_req=0 where id=?`).run(o.id)}));
app.post('/api/orders/:id/reject-cancel',need('admin'),(req,res)=>tx(res,()=>{db.prepare('update orders set cancel_req=0 where id=?').run(getO(req.params.id).id)}));

// ---- admin: products, categories, users, reports
const pv=b=>{const p={name:String(b.name||'').trim().slice(0,80),cat:String(b.cat||'General').trim().slice(0,40),price:+b.price,stock:Math.floor(+b.stock),emoji:String(b.emoji||'').slice(0,8),img:String(b.img||'')};
 if(!p.name||!(p.price>=0)||!(p.stock>=0)||p.img.length>300000)throw new Error('Check name, price, stock and image size');return p};
app.post('/api/products',need('admin'),(req,res)=>tx(res,()=>{const p=pv(req.body);return{id:db.prepare('insert into products(name,cat,price,stock,emoji,img,choice) values(?,?,?,?,?,?,?)').run(p.name,p.cat,p.price,p.stock,p.emoji,p.img,req.body.choice?1:0).lastInsertRowid}}));
app.patch('/api/products/:id',need('admin'),(req,res)=>tx(res,()=>{const o=db.prepare('select * from products where id=?').get(+req.params.id);if(!o)throw new Error('Product not found');const p=pv({...o,...req.body});
 db.prepare('update products set name=?,cat=?,price=?,stock=?,emoji=?,img=?,choice=? where id=?').run(p.name,p.cat,p.price,p.stock,p.emoji,p.img,(req.body.choice??o.choice)?1:0,o.id)}));
app.delete('/api/products/:id',need('admin'),(req,res)=>tx(res,()=>{db.prepare('delete from products where id=?').run(+req.params.id)}));
app.get('/api/categories',need('admin'),(req,res)=>res.json(db.prepare('select distinct cat from products').all().map(r=>({cat:r.cat,code:ccode(r.cat)}))));
app.post('/api/categories/regenerate',need('admin'),(req,res)=>tx(res,()=>{db.prepare('delete from cats').run()}));
app.get('/api/users',need('admin'),(req,res)=>res.json(db.prepare('select id,name,role,active from users').all()));
app.post('/api/users',need('admin'),(req,res)=>tx(res,()=>{const{name,password}=req.body||{};if(!/^[\w .-]{2,30}$/.test(name||'')||String(password||'').length<8)throw new Error('Name 2-30 characters, password at least 8');
 try{return{id:mkUser(name,password,'staff').lastInsertRowid}}catch(e){throw new Error('That name is already used')}}));
app.patch('/api/users/:id',need('admin'),(req,res)=>tx(res,()=>{const u=db.prepare('select * from users where id=?').get(+req.params.id);if(!u||u.role==='admin')throw new Error('Staff account not found');
 if(req.body.password!==undefined){if(String(req.body.password).length<8)throw new Error('Password at least 8 characters');const s=crypto.randomBytes(16).toString('hex');db.prepare('update users set hash=?,salt=? where id=?').run(hash(req.body.password,s),s,u.id);db.prepare('delete from sessions where uid=?').run(u.id)}
 if(req.body.active!==undefined){db.prepare('update users set active=? where id=?').run(req.body.active?1:0,u.id);if(!req.body.active)db.prepare('delete from sessions where uid=?').run(u.id)}}));
app.get('/api/reports/summary',need('admin'),(req,res)=>{const q=`select count(distinct o.id) orders,coalesce(sum(i.price*i.qty),0) total from orders o join items i on i.oid=o.id where o.status='Paid'`,d=new Date();d.setHours(0,0,0,0);
 res.json({allTime:db.prepare(q).get(),today:db.prepare(q+' and o.t>=?').get(d.getTime()),lowStock:db.prepare('select id,name,stock from products where stock<=5 order by stock').all()})});

// ---- printer: Star CloudPRNT style polling (secret key in the URL path)
const pk=(req,res,next)=>{const a=Buffer.from(req.params.key),b=Buffer.from(PRINTER_KEY);PRINTER_KEY&&a.length===b.length&&crypto.timingSafeEqual(a,b)?next():res.sendStatus(403)};
function ticket(o){const W=42,c=s=>' '.repeat(Math.max(0,(W-s.length)>>1))+s,l=(a,b)=>a+' '.repeat(Math.max(1,W-a.length-b.length))+b,sep='-'.repeat(W),tot=o.items.reduce((s,i)=>s+i.price*i.qty,0);
 return ['',c('RPECB SHOP'),c('ORDER TICKET'),sep,c('CODE: '+o.code),c(new Date(o.t).toLocaleString('en-GB',{timeZone:TZN})),sep,...o.items.map(i=>l(`[${i.ccode}] ${i.qty} x ${i.name}`.slice(0,34),(i.price*i.qty).toFixed(0))),sep,l('TOTAL (AED)',tot.toFixed(0)),sep,c('Pay at counter'),'','',''].join('\n')}
app.post('/cloudprnt/:key',pk,(req,res)=>{const o=db.prepare(`select id from orders where printed=0 and status not in ('Cancelled','Expired') order by id limit 1`).get();res.json(o?{jobReady:true,mediaTypes:['text/plain'],jobToken:String(o.id)}:{jobReady:false})});
app.get('/cloudprnt/:key',pk,(req,res)=>{const o=db.prepare('select * from orders where id=?').get(+req.query.token);o?res.type('text/plain').send(ticket(withItems(o))):res.sendStatus(404)});
app.delete('/cloudprnt/:key',pk,(req,res)=>{if(String(req.query.code||'').startsWith('2'))db.prepare('update orders set printed=1 where id=?').run(+req.query.token);res.sendStatus(200)});

setInterval(()=>db.transaction(()=>{for(const o of db.prepare(`select id from orders where status in ('New','Preparing','Ready') and t<?`).all(Date.now()-EXPIRE)){restock(o.id);db.prepare(`update orders set status='Expired',cancel_req=0 where id=?`).run(o.id)}db.prepare('delete from sessions where exp<?').run(Date.now())})(),60000);
app.use(express.static('public'));
app.listen(PORT,()=>console.log('RPECB SHOP server on port '+PORT));
