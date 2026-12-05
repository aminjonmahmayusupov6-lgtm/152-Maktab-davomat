(()=> {
  const btn=document.getElementById("installAppBtn");
  if(!btn)return;
  let installPrompt=null;
  const style=document.createElement("style");
  style.textContent=".install-app-btn{white-space:nowrap;padding:9px 12px;font-size:12px}.top-actions{flex-wrap:wrap;justify-content:flex-end}@media(max-width:520px){.topbar{align-items:flex-start;gap:10px}.top-actions{gap:8px}.install-app-btn{font-size:11px;padding:8px 9px}}";
  document.head.appendChild(style);
  const standalone=()=>window.matchMedia("(display-mode: standalone)").matches||window.navigator.standalone===true;
  const refresh=()=>{if(standalone()){btn.textContent="Ilova o‘rnatilgan ✓";btn.disabled=true;btn.title="Davomat Pro ilova sifatida ishlayapti";}};
  window.addEventListener("beforeinstallprompt",event=>{
    event.preventDefault();installPrompt=event;btn.hidden=false;btn.textContent="Ilovani o‘rnatish ↓";
  });
  btn.addEventListener("click",async()=>{
    if(standalone())return;
    if(installPrompt){
      installPrompt.prompt();
      await installPrompt.userChoice;
      installPrompt=null;
      refresh();
    }else{
      alert("Android Chrome: yuqoridagi ⋮ menyuni oching va «Ilovani o‘rnatish» yoki «Bosh ekranga qo‘shish» bandini tanlang. iPhone Safari: Share → Add to Home Screen.");
    }
  });
  window.addEventListener("appinstalled",()=>{btn.textContent="Ilova o‘rnatildi ✓";btn.disabled=true;installPrompt=null;});
  if("serviceWorker" in navigator){
    window.addEventListener("load",()=>navigator.serviceWorker.register("/service-worker.js").catch(err=>console.warn("PWA service worker:",err)));
  }
  refresh();
})();