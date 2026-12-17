const el = id => document.getElementById(id);
const modes = {
 login:['ورود به حساب','برای ورود، ایمیل و رمز عبور خود را وارد کنید.','ورود'],
 register:['ساخت حساب','کد تأیید به ایمیل شما ارسال می‌شود.','ارسال کد تأیید'],
 verify:['تأیید ایمیل','اگر ایمیل آزاد باشد، کد تا ۱۰ دقیقه اعتبار دارد. پوشهٔ هرزنامه را هم بررسی کنید.','تأیید و ساخت حساب'],
 forgot:['بازیابی رمز عبور','ایمیل حساب را وارد کنید. لینک تغییر رمز تا ۳۰ دقیقه معتبر است.','ارسال لینک بازیابی'],
 reset:['رمز جدید','ایمیل حساب و رمز جدید را وارد کنید.','ذخیرهٔ رمز جدید']
};
let mode, token = new URLSearchParams(location.hash.slice(1)).get('reset');
if(token) history.replaceState(null,'','/login');
function show(next,msg=''){
 mode=next;
 const [title,intro,button]=modes[mode];
 el('title').textContent=title;el('intro').textContent=intro;el('submit').textContent=button;
 el('status').textContent=msg;
 el('signin').hidden=mode==='login';el('join').hidden=el('lost').hidden=mode!=='login';
 el('verify').hidden=el('code').disabled=mode!=='verify';el('code').required=mode==='verify';
 el('email').readOnly=mode==='verify';
 el('pass').hidden=el('password').disabled=['register','forgot'].includes(mode);
 el('password').autocomplete=mode==='login'?'current-password':'new-password';
 el('password').minLength=mode==='login'?1:10;
 el('label').textContent=mode==='login'?'رمز عبور':'رمز جدید (حداقل ۱۰ نویسه)';
 el('password').value=el('code').value='';
}
function navigate(){
 const reset=new URLSearchParams(location.hash.slice(1)).get('reset');
 if(reset){token=reset;history.replaceState(null,'','/login');show('reset');return}
 show(['register','forgot'].includes(location.hash.slice(1))?location.hash.slice(1):'login')}
window.onhashchange=navigate;
if(token)show('reset');else navigate();
el('form').onsubmit=async e=>{
 e.preventDefault();
 const action=mode;
 const code=action==='reset'?token:el('code').value.replace(/[۰-۹٠-٩]/g,d=>'۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩'.indexOf(d)%10);
 el('submit').disabled=true;
 try{
  const res=await fetch('/api/account/'+action,{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({email:el('email').value,password:el('password').value,code})});
  const data=await res.json();
  if(action!==mode)return;
  if(!res.ok)throw Error(typeof data.detail==='string'?data.detail:'اطلاعات فرم را بررسی کنید.');
  if(action==='login'){location.replace('/dashboard');return}
  history.replaceState(null,'','/login');
  if(action==='register')show('verify','شناسهٔ پیگیری '+data.ref);
  else if(action==='forgot')show('login','در صورت فعال بودن حساب، لینک ارسال می‌شود. شناسهٔ پیگیری '+data.ref);
  else show('login',action==='reset'?'رمز تغییر کرد. وارد شوید.':'حساب ایجاد شد. وارد شوید.');
 }catch(err){el('status').textContent=err.message}
 finally{el('submit').disabled=false}
};
