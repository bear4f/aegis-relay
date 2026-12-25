import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import https from 'node:https';
import {probe,diagnoseRoute} from '../src/diagnostics.js';
const TEST_TLS_CERT=`-----BEGIN CERTIFICATE-----
MIIDGjCCAgKgAwIBAgIUIbeDFssFh3d60STn8JZVJvohWqwwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDcyNDA1NTI1MFoXDTM2MDcy
MTA1NTI1MFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA9iy6USej/1gfA6i3VMIW50jPmKVZ5eoPoq/7Qhg9rMrv
Mp4o9ooOPql8fcN1JvapdzKmpwNN3vRJ1uDTLzZIyEBoxzlDqMi9VNxvx5jGItCb
zZeICOTX8cQeVYLAKuHEPfas8glDcdb/lprAlmFibCvJjwzmuOUQN/9BnvRAq6Zl
KLDNifU4yioQ3Qz6C54TxJ6n+MJJ82nuDYaTU1TrHG/JmZHPi5EwgLbtrQJD2zan
weaQ0xNXDTn1qiEFNcZneJlrfIl/vRolek+oLBVSRJZVBy9YndqNcWJBvMN7SAKi
azjhopT3IE+gLZDgWBX9MXc0Z4nW+OqitSxSJOsvOwIDAQABo2QwYjAdBgNVHQ4E
FgQUenmbQNQSe/COwsnTsxltYWHxsy0wHwYDVR0jBBgwFoAUenmbQNQSe/COwsnT
sxltYWHxsy0wDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA0GCSqG
SIb3DQEBCwUAA4IBAQCqlmOe4Yp4K58Gla3pxvTHltAE9qfg2eEuVkh2PxsuXNSU
ZKnl67BQISYqXP7DjiTq1egRxJMvVwXDO3q4MI2Ix3jXkZWj7GQTXBKqKkRVE9O/
yQ21UmxxHp9VK0tDLhNHtR+D+LjPsy1NypMvxN+nIAcFnAkI8fJKevBtRqqUrHhJ
1BKdXpbXp91HKLO+o01bcQ6NyERbpUTTGy2qAArJazG7d85F3VOIEchTHQtzL+2Y
5432ED4S56qXF7qfMVCmiUYvTzexdzwt4v7n+E7uqxRJi3r4LTOvFhC7yGV2JTww
UW6shJSvafPlYbn9c1fC5ZPZZEa6lh5bAxiPEVD1
-----END CERTIFICATE-----`;
const TEST_TLS_KEY=`-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQD2LLpRJ6P/WB8D
qLdUwhbnSM+YpVnl6g+ir/tCGD2syu8ynij2ig4+qXx9w3Um9ql3MqanA03e9EnW
4NMvNkjIQGjHOUOoyL1U3G/HmMYi0JvNl4gI5NfxxB5VgsAq4cQ99qzyCUNx1v+W
msCWYWJsK8mPDOa45RA3/0Ge9ECrpmUosM2J9TjKKhDdDPoLnhPEnqf4wknzae4N
hpNTVOscb8mZkc+LkTCAtu2tAkPbNqfB5pDTE1cNOfWqIQU1xmd4mWt8iX+9GiV6
T6gsFVJEllUHL1id2o1xYkG8w3tIAqJrOOGilPcgT6AtkOBYFf0xdzRnidb46qK1
LFIk6y87AgMBAAECggEAUQTdeRIjzkjxRCIF3FZYdVwoPqPE139WEAP9HH6f5buQ
R8d30dQT5hmfyEBI0T8C/SDlajgTK9qYZqjtuC8Uext/oHm/Q9B1R3WZMEaehxzC
+kHx2oN+cqpKFXiHyFUvYflKaAoWcWQCEE30Lkn0u4cZugPT92wkD1np/eeDVToz
+Hj1M7V4651giolXGFSaAcjejpsoUUL0rGa3t+y0FH5ued1Qs6zBkgUCBrdswCZu
NBLfSAsyxEJL4Cks3rSVYqydXjMRKgmNv6XDJ0/zcZIYckTOhnpdz3FS+90RnY3C
jfyzICd46pKkwWlN8HPz6ce5us+kNiyQg4zhep1I6QKBgQD7865DfH49t6PYzAMW
Q9qS1nwE361kfX2LoM2+4MrgNPdnkC5y7kgY3CugcSEz+rcn2+ejkyp6bxhMmjXU
lLA8tUvunzPxsRgsRqXmLXK66sjFLQKMAnRidOAEw6SsBl/mxHSyVjmRZqf5A2OY
uQ/EcWkdH3iN0obKk3VQCluGnQKBgQD6IUjgzmW6UI82ufVBD9LDVQEgju5h+N6a
/9seHzDfIR+LcZZqPXBXAGP9zHjxTsgV5DPktH3y+Sc5rdt8r71BkmQY9FrL7hbv
umF6h/4UWQNjGitFRkzrXAow8p2WXIavgC1131WOmeMZr94G7UDflRsX21IEtEwN
BKGk1Qk5twKBgQDGuNXLHudHcI/IEGmi5xP/2zJoea/+YchjGAsPsafynXRB+APa
3Lx69zVlz7UblXVe9+DFMO9BMFzfFoa8zCYRTAG/DUzgJgll6rcxTMmASmzesHig
y9LWUU7cEx/QGxsLHgrZGo8/ctOr4ZNtwxF/pN/+e3MPkWyFXTcbUYANNQKBgDXS
b7If93fN2eM2xHVJiFqLsgBlgRoHyS6lG2sx3vxETltdB7a4nbG63clA9E1IXHmJ
bzkpNWjRAAXDSVVdI2Y2r99GxTrYcosHGe6Z0KxkMvxiJyly5R5H4dGCgzJVmo2t
ERsqAWj76Agg9a+b4be6h+fsQ4vLmAm9E2M6jA+lAoGBAOebSYeSMYuMzgODkGRO
kfL9Um4iVQAbDUGrvQbRJ0SjhQloUBXlAZNp28Q5lezjNaENnVeved1N9F8/10Q2
g5w9ie66oBzW1c1Ve0GaViRTvxESzmJLqd+bEFrYb3v7pSe9j6XQ3E+PcjDn4ExD
ls0YYpE+ePrxn7w5QCBLTtjZ
-----END PRIVATE KEY-----`;
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
test('diagnostics report Emby version without exposing target',async()=>{const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({Version:'4.9.1'}))}),port=await listen(server);const result=await probe(`http://127.0.0.1:${port}`,{allowPrivate:true});assert.equal(result.online,true);assert.equal(result.embyVersion,'4.9.1');assert.equal(result.target,'[encrypted upstream]');const route=await diagnoseRoute({id:'n',alias:'home',name:'Home',upstreams:[`http://127.0.0.1:${port}`],allowPrivate:true});assert.equal(route.main[0].online,true);assert.equal(route.stream,null);await close(server)});
test('an interrupted diagnostic response is reported without crashing the service',async()=>{const server=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json','content-length':'100'});res.write('{"Version":"4');setImmediate(()=>res.socket.destroy())}),port=await listen(server);const result=await probe(`http://127.0.0.1:${port}`,{allowPrivate:true});assert.equal(result.online,false);assert.equal(result.status,200);assert.match(result.error,/中途断开/);await close(server)});
test('HTTPS diagnostics capture peer certificate details before the socket returns to the pool',async()=>{
  const server=https.createServer({cert:TEST_TLS_CERT,key:TEST_TLS_KEY},(req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({Version:'4.9.3'}))}),port=await listen(server);
  try{
    const result=await probe(`https://127.0.0.1:${port}`,{allowPrivate:true,tlsVerify:false});
    assert.equal(result.online,true);
    assert.equal(result.embyVersion,'4.9.3');
    assert.ok(result.tls,'tls metadata must be present');
    assert.equal(result.tls.issuer,'localhost');
    assert.ok(result.tls.validTo,'validTo must not be empty after end event');
  }finally{await close(server)}
});
