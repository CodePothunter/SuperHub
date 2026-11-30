/* One reading page for the local sample documents. */
(() => {
 const page = document.querySelector('#document-preview');
 const title = page.querySelector('#demo-document-title');
 const context = page.querySelector('#demo-document-context');
 const body = page.querySelector('#demo-document-body');
 const tour = [...document.querySelectorAll('body > :is(header, main, footer)')].filter(element => element !== page);
 const tourTitle = document.title;
 const report = {title:'接入排查报告.md',source:'产品研发 · 接入修复方案'};
 const reportContent = document.querySelector('#demo-report-content');
 const hash = '#document-preview';
 let origin;

 function sync() {
  if (location.hash === hash) {
   if (!page.hidden) return;
   const sample = history.state?.demoDocument ?? report;
   title.textContent = sample.title;
   context.textContent = sample.source + ' · 样例文档';
   if (sample.title === report.title) body.replaceChildren(reportContent.content.cloneNode(true));
   else {
    const text = document.createElement('p');
    text.textContent = sample.text;
    body.replaceChildren(text);
   }
   document.title = sample.title + ' · SuperHub 演示';
   for (const element of tour) element.hidden = true;
   page.hidden = false;
   window.scrollTo({top:0,behavior:'instant'});
   title.focus({preventScroll:true});
  } else if (!page.hidden) {
   page.hidden = true;
   for (const element of tour) element.hidden = false;
   document.title = tourTitle;
   if (origin) {
    window.scrollTo({top:origin.scroll,behavior:'instant'});
    if (origin.trigger.isConnected) origin.trigger.focus({preventScroll:true});
    origin = undefined;
   }
  }
 }

 function open(sample, trigger) {
  origin = {trigger,scroll:window.scrollY};
  history.pushState({demoDocument:sample}, '', hash);
  sync();
 }

 document.addEventListener('preview-document', event => open(event.detail,event.target));
 document.addEventListener('click', event => {
  const trigger = event.target.closest('[data-report]');
  if (trigger) open(report,trigger);
 });
 page.querySelector('#demo-document-back').addEventListener('click', () => {
  if (history.state?.demoDocument) history.back();
  else {
   history.replaceState(null, '', '#workspaces');
   sync();
   document.querySelector('#workspaces').scrollIntoView({behavior:'instant'});
  }
 });
 window.addEventListener('hashchange',sync);
 sync();
})();
