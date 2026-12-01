const {createApp}=require(require('path').resolve(__dirname,'../src/app'));
const {anthropicStub,openaiStub,APP,tmpDir,modelsFor}=require(require('path').resolve(__dirname,'../test/helpers'));
(async()=>{
 const ext=await anthropicStub({calls:[],answer:APP('Ext'),fail:'billing'});
 const int=await openaiStub({calls:[],model:'qwen',answer:'Name: متجر الورد\nSummary: بنيت متجر ورد بسيط.\n<!DOCTYPE html><html dir="rtl"><body style="font-family:system-ui"><h1>متجر الورد</h1><p>باقات اليوم</p></body></html>'});
 const dir=tmpDir();
 const app=createApp({models:modelsFor(ext,int),dataDir:dir,webDir:require('path').resolve(__dirname,'../../web'),adminToken:'secret',env:{TEST_KEY:'k'},bootstrapAdmin:{email:'admin@bannaa.test',password:'Admin12345',name:'المدير'},publicUrl:'http://127.0.0.1:8898'});
 await app.ready; app.server.listen(8898,'127.0.0.1',()=>console.log('up '+dir));
})();
