/** HTTPS fixtures for an isolated DSH profile. Only named test hosts use the loopback server. */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'

export async function connectorTls(fixture, names, handler) {
  const tlsKey = join(fixture,'key.pem'), cert = join(fixture,'cert.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj',`/CN=${names[0]}`,
    '-addext',`subjectAltName=${names.map(name=>'DNS:'+name).join(',')}`,'-keyout',tlsKey,'-out',cert],{stdio:'ignore'})
  const fixtureServer = createServer({key:readFileSync(tlsKey),cert:readFileSync(cert)},handler)
  await new Promise((resolve,reject) => fixtureServer.once('error',reject).listen(0,'127.0.0.1',resolve))
  const startHook = join(fixture,'tls-fixture.mjs')
  writeFileSync(startHook,`import https from 'node:https'
  import dns from 'node:dns/promises'
  import { syncBuiltinESMExports } from 'node:module'
  const fixture = new Set(${JSON.stringify(names)})
  const originalLookup = dns.lookup
  const originalRequest = https.request
  dns.lookup = (host, options) => fixture.has(host.replace(/\\.$/,'')) ? Promise.resolve([{address:'93.184.216.34',family:4}]) : originalLookup(host,options)
  https.request = (options, ...rest) => options && typeof options === 'object' && fixture.has(options.servername)
    ? originalRequest({...options,hostname:'127.0.0.1',port:${fixtureServer.address().port}},...rest) : originalRequest(options,...rest)
  syncBuiltinESMExports()
  `)

  return {fixtureServer,startHook,cert}
}

export async function serveManagedMcp(req,res,key,managedRequests,search) {
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401).end(); return }
  if (req.method === 'DELETE') { res.writeHead(204).end(); return }
  if (req.method !== 'POST') { res.writeHead(405).end(); return }
  let raw = ''
  for await (const part of req) raw += part
  const message = JSON.parse(raw)
  managedRequests.push({method:message.method, tool:message.params?.name, arguments:message.params?.arguments})
  if (message.id === undefined) { res.writeHead(202).end(); return }
  let result
  if (message.method === 'initialize') {
    result = {protocolVersion:'2025-11-25',serverInfo:{name:'Private Notes Fixture',version:'1.0.0'},capabilities:{tools:{}}}
  }
  if (message.method === 'tools/list') {
    result = {tools:[{name:'memo_search',description:'只读搜索笔记正文。日期包含起止日期，格式 YYYY-MM-DD。整个日期范围可以直接查询，关键词可省略。',
      inputSchema:{type:'object',properties:{query:{type:'string'},start_date:{type:'string'},end_date:{type:'string'},
        limit:{type:'integer',minimum:1,maximum:50}}}}]}
  }
  if (message.method === 'tools/call' && message.params?.name === 'memo_search') result=search(message)
  const reply = JSON.stringify({jsonrpc:'2.0',id:message.id,...result ? {result} : {error:{code:-32601,message:'Method not found'}}})
  if (message.method === 'tools/call' && result) {
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.end(`event: message\ndata: ${reply}\n\n`)
  } else {
    res.writeHead(200,{'content-type':'application/json'})
    res.end(reply)
  }
}
