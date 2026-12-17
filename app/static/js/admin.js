const el=id=>document.getElementById(id);
async function request(path,body){
 const res=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
 if(res.status===401)location.replace('/login');
 const data=await res.json();
 if(!res.ok)throw Error(typeof data.detail==='string'?data.detail:'درخواست انجام نشد.');
 return data;
}
function add(parent,tag,text){
 const node=document.createElement(tag);node.textContent=text;parent.append(node);return node;
}
async function load(path,body={}){
 try{
  if(path)await request(path,body);
  const data=await request('/api/admin');
  const labels={missing_keys:'کلید تنظیم نشده',waiting_market:'منتظر شروع بازار',paused:'سهمیه متوقف است',
   session_complete:'پایان سهمیهٔ جلسه',provider_wait:'انتظار سرویس بورس',storage_limit:'کمبود فضا',needs_budget:'سهمیه تعیین نشده',
   quota_exhausted:'اتمام سهمیه',fetching:'در حال دریافت',retrying:'در انتظار تلاش بعدی',collecting:'مجاز به دریافت'};
  el('state').textContent=data.enabled?'فعال · '+(labels[data.run_state]||'مجاز به دریافت'):'متوقف';
  el('seconds').value=data.interval;
  el('last').textContent='آخرین دریافت ثبت‌شده در پردازش وب '+(data.last||'—');
  const toggle=el('toggle');toggle.disabled=false;
  toggle.textContent=data.enabled?'توقف دریافت':'فعال کردن دریافت';
  toggle.className=data.enabled?'danger':'';
  toggle.onclick=()=>load('/api/admin/collection/'+(data.enabled?'stop':'start'));
  el('users').replaceChildren();el('mail').replaceChildren();
  for(const u of data.users){
   const row=add(el('users'),'div','');row.className='row';
   add(row,'bdi',u.email);add(row,'span',u.admin?'مدیر':u.locked?'قفل':'فعال');
   if(u.admin)continue;
   const base='/api/admin/users/'+u.id+'/';
   add(row,'button',u.locked?'باز کردن':'قفل کردن').onclick=()=>load(base+(u.locked?'unlock':'lock'));
   const del=add(row,'button','حذف');del.className='danger';
   del.onclick=()=>{if(confirm('حساب و اطلاعات شخصی '+u.email+' حذف شوند؟'))load(base+'delete')};
  }
  for(const m of data.deliveries){
   const row=add(el('mail'),'div','');row.className='row';
   add(row,'bdi',m.ref);add(row,'span',new Date(m.created*1000).toLocaleString('fa-IR'));
   add(row,'bdi',({queued:'در صف',skipped:'ارسال نشد',accepted:'پذیرفته شد'})[m.state]||m.state);
  }
  el('status').textContent=path?'تغییرات ثبت شد.':'';
 }catch(e){el('status').textContent=e.message}
}
el('period').onsubmit=e=>{e.preventDefault();load('/api/bourseyar/collection-interval',{interval_seconds:Number(el('seconds').value)})};
load();
