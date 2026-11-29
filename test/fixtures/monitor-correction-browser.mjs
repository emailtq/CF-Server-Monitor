import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vue from '@vitejs/plugin-vue';
import {createServer} from './admin-ui/notification-matrix-server.mjs';

// Isolated, compiled UI uses the very same Worker/D1 as the real Go test; no API response mocks.
export async function startCorrectionBrowserFixture(h,token,evidence,testControl) {
  const parent=path.join(os.tmpdir(),'cfsm-admin-ui-evidence');
  await fs.mkdir(parent,{recursive:true});
  const out=await fs.mkdtemp(path.join(parent,'s3-correction-'));
  let finished=false;
  const middleware={name:'s3-real-worker-api',configureServer(server) {
    server.middlewares.use(async(request,response,next)=>{
      const url=new URL(request.url,'http://fixture.invalid');
      if(url.pathname==='/test/browser-finished'){finished=true;response.end('ok');return;}
      if(url.pathname==='/test/peer'&&testControl){response.end(JSON.stringify(await testControl(url)));return;}
      if(!url.pathname.startsWith('/api/')&&url.pathname!=='/admin/api')return next();
      try {
        const chunks=[];for await(const chunk of request)chunks.push(chunk);
        const result=await h.fetch(url.pathname+url.search,{method:request.method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Origin:'https://example.com'},...(['GET','HEAD'].includes(request.method)?{}:{body:Buffer.concat(chunks)})});
        response.statusCode=result.status;for(const [key,value] of result.headers)if(!['content-encoding','transfer-encoding','content-length'].includes(key))response.setHeader(key,value);
        const body=Buffer.from(await result.arrayBuffer());
        if(url.pathname==='/admin/api')await fs.appendFile(path.join(evidence,'S3-browser-api.jsonl'),JSON.stringify({request:Buffer.concat(chunks).toString(),status:result.status,response:body.toString()})+'\n');
        response.end(body);
      }catch(error){response.statusCode=503;response.end(JSON.stringify({error:error.message}));}
    });
  }};
  const server=await createServer({cacheDir:path.join(out,'.cache'),configFile:false,plugins:[vue(),middleware],apiMiddlewarePlugin:middleware,publicDir:path.resolve('public')});
  const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
  await fs.writeFile(path.join(evidence,'S3-browser-live.json'),JSON.stringify({origin,entry:origin+'/test/fixtures/admin-ui/index.html?mode=admin&locale=en#/admin',out,transport:'compiled Vue -> loopback proxy -> same actual Go Worker/DO/D1'},null,2));
  return {finished:()=>finished,close:()=>server.close()};
}
