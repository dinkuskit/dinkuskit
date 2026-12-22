import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accountForm, request, signup, startMerchantTestRuntime, stopRuntime } from './helpers/merchant-harness.mjs';

test('shared service routes require separate consent and display processor setup authority', async () => {
  let runtime = await startMerchantTestRuntime(); const owner = new Map(); const outsider = new Map();
  try {
    await signup(runtime,'shared-owner@example.test',owner); await signup(runtime,'shared-outsider@example.test',outsider);
    const origin = 'https://shared-route.example.test';
    async function start(service) {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const client = `dinkus-${service}-emdash`;
      const callback = `${origin}/_emdash/admin/plugins/${{ payments:'r_3brsc2on3bu673rn/status', commerce:'r_gshdrqaldna3r7sn/settings', ship:'r_ehdlg5cxkb3ffqvr/shipping' }[service] ?? 'dinkus-inventory/inventory'}`;
      const response = await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service,site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})});
      assert.equal(response.status,200); const body=await response.json();
      assert.equal(body.protocol_version,2);
      const receipt={version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service,site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at};
      assert.equal((await request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify(receipt)})).status,200);
      return {body,client,verifier,callback,path:`/account/connect?connection_id=${body.connection_id}`};
    }
    async function approve(c,jar=owner) { return request(runtime,jar,c.path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,'action=approve')}); }
    async function token(c) { return request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:c.client,connection_id:c.body.connection_id,code_verifier:c.verifier})}); }
    const inventory=await start('inventory'); assert.equal((await approve(inventory)).headers.get('location'),inventory.callback);
    // Payments joins a store Commerce has connected (store-connect-flow-081).
    const early=await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:'dinkus-payments-emdash',service:'payments',site_origin:'https://no-commerce.example.test',callback_uri:'https://no-commerce.example.test/_emdash/admin/plugins/r_3brsc2on3bu673rn/status',code_challenge:'c'.repeat(43),code_challenge_method:'S256'})});
    assert.deepEqual([early.status,await early.json()],[409,{error:'connect_commerce_first'}]);
    const commerce=await start('commerce'); assert.equal(commerce.body.site_id,inventory.body.site_id);
    assert.equal((await approve(commerce)).headers.get('location'),commerce.callback);
    const commerceKey=(await (await token(commerce)).json()).store_key; assert.match(commerceKey,/^dk_store_/);
    const payments=await start('payments'); assert.equal(payments.body.site_id,inventory.body.site_id);
    assert.equal((await token(payments)).status,400);
    const consent=await request(runtime,owner,payments.path); assert.equal(consent.status,200); const html=await consent.text();
    assert.match(html,/payments/i); assert.match(html,/processor/i); assert.doesNotMatch(html,/read.only access/i);
    assert.equal((await approve(payments)).headers.get('location'),payments.callback); assert.equal((await token(payments)).status,200);
    const sites=await request(runtime,owner,'/account/sites'); const siteHtml=await sites.text(); assert.match(siteHtml,/inventory/i); assert.match(siteHtml,/payments/i);
    const outsideSites=await request(runtime,outsider,'/account/sites'); assert.doesNotMatch(await outsideSites.text(),/shared-route\.example\.test/);
    const revoke=await request(runtime,owner,'/account/sites',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,owner,new URLSearchParams({action:'revoke',site_id:payments.body.site_id,service:'payments'}).toString())});
    assert.equal(revoke.status,303);
    assert.equal((await token(inventory)).status,200,'Payments revoke leaves Inventory grant redeemable');
    const again=await start('payments'); assert.equal((await token(again)).status,400,'revoked Payments needs fresh consent');
    assert.equal((await approve(again)).headers.get('location'),again.callback,'the owner reconnects Payments by explicit consent'); assert.equal((await token(again)).status,200);

    // Set up Commerce: Commerce's own key from Connect, traded for passes for the services that are on.
    const siteId=payments.body.site_id;
    const post=async (jar,fields)=>request(runtime,jar,'/account/sites',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,new URLSearchParams(fields).toString())});
    const trade=(key,scope,audience)=>request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:siteId,scope,audience})});
    const setup=await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text();
    assert.match(setup,/Set up Commerce/); assert.match(setup,/press Connect in Commerce first/); assert.match(setup,/Ship can also connect without Commerce/);
    assert.doesNotMatch(setup,/Turn on Ship/,'Ship has no switch: it turns on when it connects (store-connect-ship-on-at-setup-126)');
    assert.match(setup,/Ship: Off. Press Connect or Finish setup in the Ship plugin in EmDash to turn it on./);
    assert.doesNotMatch(setup,/Create store key|Replace key|Store key:|[Pp]aste/,'no store key to make or paste');
    assert.equal((await post(owner,{action:'store_key',site_id:siteId})).status,303,'the old Create store key button does nothing');
    assert.match(setup,/Coupons: Set up in your store. Coupons is its own EmDash plugin, so there is nothing to turn on here./); assert.doesNotMatch(setup,/Coming soon/); assert.doesNotMatch(setup,/Turn on Coupons/,'Coupons runs in the store, with no switch here');
    const key=commerceKey;
    assert.doesNotMatch(setup,new RegExp(key),'the key is never shown');
    const pass=await trade(key,'payments:checkout','dinkus-payments'); assert.equal(pass.status,200);
    const issued=await pass.json(); assert.equal(issued.token_type,'Bearer'); assert.equal(issued.expires_in,300);
    const claims=JSON.parse(Buffer.from(issued.access_token.split('.')[1],'base64url').toString());
    assert.equal(claims.aud,'dinkus-payments'); assert.equal(claims.scope,'payments:checkout'); assert.equal(claims.site_id,siteId); assert.equal(claims.iss,'https://dinkuskit.com/account');
    assert.equal(claims.site_origin,origin,'the pass carries the store address Connect checked, for Payments return pages');
    assert.equal((await post(outsider,{action:'service',site_id:siteId,service:'ship',on:'1'})).status,303);
    assert.deepEqual(await (await trade(key,'ship:orders','dinkus-ship')).json(),{error:'service_not_enabled'},'another business cannot turn on Ship for this store');
    assert.equal((await post(owner,{action:'service',site_id:siteId,service:'coupons',on:'1'})).status,303);
    assert.deepEqual(await (await trade(key,'coupons:checkout','dinkus-coupons')).json(),{error:'scope_not_allowed'},'Commerce\'s key gets no coupon passes: Coupons answers inside the store');
    assert.equal((await post(owner,{action:'service',site_id:siteId,service:'ship',on:'1'})).status,303);
    assert.deepEqual(await (await trade(key,'ship:orders','dinkus-ship')).json(),{error:'service_not_enabled'},'the old Turn on Ship form does nothing');
    const shipConnect=await start('ship'); await approve(shipConnect); assert.equal((await token(shipConnect)).status,200,'connecting Ship turns it on');
    const shipPass=await trade(key,'ship:orders','dinkus-ship'); assert.equal(shipPass.status,200);
    assert.equal(JSON.parse(Buffer.from((await shipPass.json()).access_token.split('.')[1],'base64url').toString()).site_origin,origin);
    const shipOn=await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text();
    assert.match(shipOn,/Ship: On/); assert.match(shipOn,/Disconnect Ship/); assert.doesNotMatch(shipOn,/Turn off Ship/);
    const reconnect=await start('commerce'); await approve(reconnect); const replaced=(await (await token(reconnect)).json()).store_key; assert.notEqual(replaced,key);
    assert.deepEqual(await (await trade(key,'payments:checkout','dinkus-payments')).json(),{error:'invalid_store_key'},'Connect again stops the old key');
    assert.equal((await trade(replaced,'payments:checkout','dinkus-payments')).status,200);
    assert.doesNotMatch(await (await request(runtime,outsider,'/account/sites')).text(),/Set up Commerce/);

    // Checkout settings: read from Payments' own status, saved for Commerce to read, and shown.
    const unescape=text=>text.replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
    const showSettings=async (jar,fields={})=>{ const page=await post(jar,{action:'checkout_settings',site_id:siteId,shipping_mode:'flat',shipping_amount:'5.00',payments_mode:'test',...fields}); return {status:page.status,html:await page.text()}; };
    assert.match((await showSettings(owner)).html,/could not reach Payments/,'Payments did not answer');
    assert.match((await showSettings(owner,{shipping_amount:'five'})).html,/Enter the flat shipping charge in dollars/);
    assert.equal((await request(runtime,new Map(),'/__proof/payments-status',{method:'POST',body:JSON.stringify({site_id:siteId,body:{state:'ready',bindingRef:'bind_route_1',connectionEvidence:{provider:'stripe',accountRef:'acct_1RouteTest'}}})})).status,200);
    const shown=await showSettings(owner); assert.equal(shown.status,200); assert.match(shown.html,/Saved. Commerce reads these itself/);
    // Astro's scoped component styles add attributes to both tags.
    const savedSettings = html => {
      const match = html.match(/<pre\b[^>]*><code\b[^>]*>([\s\S]*?)<\/code><\/pre>/);
      assert.ok(match, 'saved settings include their JSON code block');
      return JSON.parse(unescape(match[1]));
    };
    const settings=savedSettings(shown.html);
    assert.equal(settings.schema,'dinkuskit.commerce.registry-checkout/v1'); assert.equal(settings.commerceOrigin,origin); assert.equal(settings.siteId,siteId);
    assert.deepEqual([settings.bindingRef,settings.providerId,settings.stripeAccountId,settings.mode],['bind_route_1','stripe','acct_1RouteTest','test']);
    assert.deepEqual(settings.shipping,{configurationId:`shipping-${siteId}`,revision:1,mode:'flat',amount:{currency:'USD',minor:'500'}});
    assert.deepEqual(settings.ship,{origin:'https://ship.dinkuskit.com',audience:'dinkus-ship'}); assert.equal('coupons' in settings,false,'Coupons has no hosted service');
    const call=await (await request(runtime,new Map(),`/__proof/payments-status-call?site_id=${encodeURIComponent(siteId)}`)).json();
    const statusClaims=JSON.parse(Buffer.from(call.token.split('.')[1],'base64url').toString());
    assert.deepEqual([statusClaims.aud,statusClaims.scope,statusClaims.site_id],['dinkus-payments','payments:admin',siteId]);
    const outside=await showSettings(outsider,{shipping_amount:'9.00'}); assert.doesNotMatch(outside.html,/bind_route_1/,'another business sees no settings for this store');
    assert.match(await (await request(runtime,owner,'/account/sites')).text(),/value="5\.00"/,'the saved charge is kept, not the outsider\'s');
    const turnOffShip=await post(owner,{action:'disconnect_plugin',site_id:siteId,plugin:'ship'});
    assert.equal(turnOffShip.headers.get('location'),`/account/sites?changed=${siteId}`);
    assert.match(await (await request(runtime,owner,`/account/sites?changed=${siteId}`)).text(),/Commerce picks up the change within 5 minutes/);
    const withoutShip=savedSettings((await showSettings(owner)).html);
    assert.equal('ship' in withoutShip,false,'Ship is left out once it is off'); assert.equal(withoutShip.shipping.revision,1,'the charge did not change');

    // Sign in with DinkusKit.com for Ship's label page.
    const pkce=()=>{ const verifier=randomBytes(32).toString('base64url'); return {verifier,challenge:createHash('sha256').update(verifier).digest('base64url')}; };
    const shipState=`route-state-${'s'.repeat(32)}`;
    const shipPath=challenge=>`/account/ship-sign-in?${new URLSearchParams({site_id:siteId,state:shipState,code_challenge:challenge,code_challenge_method:'S256'})}`;
    const shipBack=async (jar,path)=>{ const page=await request(runtime,jar,path); assert.equal(page.status,303); assert.equal(page.headers.get('referrer-policy'),'no-referrer'); const url=new URL(page.headers.get('location')); assert.equal(`${url.origin}${url.pathname}`,'https://ship.dinkuskit.com/auth/callback'); assert.equal(url.searchParams.get('state'),shipState); return url; };
    const shipToken=body=>request(runtime,new Map(),'/api/ship-sign-in/token',{method:'POST',body:JSON.stringify(body)});
    const first=pkce();
    const signedOut=await request(runtime,new Map(),shipPath(first.challenge));
    assert.equal(signedOut.headers.get('location'),`/account/sign-in?callbackURL=${encodeURIComponent(shipPath(first.challenge))}`,'sign-in first, then back to the same request');
    assert.equal((await shipBack(owner,shipPath(first.challenge))).searchParams.get('error'),'ship_not_enabled','Ship is off');
    const shipAgain=await start('ship'); await approve(shipAgain); assert.equal((await token(shipAgain)).status,200,'the owner\'s Approve connects Ship again and turns it on');
    const back=await shipBack(owner,shipPath(first.challenge));
    const signed=await shipToken({code:back.searchParams.get('code'),code_verifier:first.verifier}); assert.equal(signed.status,200);
    const signedBody=await signed.json();
    const shipClaims=JSON.parse(Buffer.from(signedBody.access_token.split('.')[1],'base64url').toString());
    assert.deepEqual([shipClaims.aud,shipClaims.scope,shipClaims.site_id,shipClaims.email,shipClaims.iss],['dinkus-ship','ship:labels',siteId,'shared-owner@example.test','https://dinkuskit.com/account']);
    assert.equal((await shipToken({code:back.searchParams.get('code'),code_verifier:first.verifier})).status,400,'a code works once');
    const refreshed=await shipToken({grant_type:'refresh_token',refresh_token:signedBody.refresh_token}); assert.equal(refreshed.status,200);
    assert.equal((await shipBack(outsider,shipPath(pkce().challenge))).searchParams.get('error'),'access_denied','another business');
    assert.equal((await shipBack(owner,`${shipPath(first.challenge)}&redirect_uri=${encodeURIComponent('https://evil.example.test/')}`)).searchParams.get('error'),'invalid_request','the return address cannot be changed');
    const noState=await request(runtime,owner,`/account/ship-sign-in?site_id=${siteId}`); assert.equal(noState.status,400); assert.match(await noState.text(),/not complete/);
    // Restart only this local fixture with the exact server-owned registration.
    // Persistent identity, grant and key survive; no fixture auth endpoint bypasses the built routes.
    const legacyRefresh = (await refreshed.json()).refresh_token;
    const oldPending = pkce();
    const oldBack = await shipBack(owner,shipPath(oldPending.challenge));
    const prior = runtime;
    await prior.worker.stop();
    runtime = await startMerchantTestRuntime({ persistTo: prior.persistTo, secret: prior.secret, jwt: prior.jwt, origin: prior.origin, port: Number(new URL(prior.origin).port), shipSandboxRegistration: { siteId, generation: 'test-generation-1' } });
    runtime.ownedPersist = prior.ownedPersist;
    assert.equal((await trade(replaced,'ship:orders','dinkus-ship')).status,403);
    const sandboxPass = generation => request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${replaced}`},body:JSON.stringify({site_id:siteId,scope:'ship:orders',audience:'dinkus-ship-sandbox',generation})});
    assert.equal((await sandboxPass('stale-generation')).status,403);
    const machine = await sandboxPass('test-generation-1'); assert.equal(machine.status,200);
    const machineClaims = JSON.parse(Buffer.from((await machine.json()).access_token.split('.')[1],'base64url').toString());
    assert.deepEqual([machineClaims.aud,machineClaims.ship_recipient,machineClaims.ship_generation,machineClaims.ship_mode],['dinkus-ship-sandbox','ship-sandbox','test-generation-1','test']);
    assert.equal((await shipToken({code:oldBack.searchParams.get('code'),code_verifier:oldPending.verifier})).status,400,'legacy code cannot upgrade');
    assert.equal((await shipToken({grant_type:'refresh_token',refresh_token:legacyRefresh})).status,400,'legacy family cannot upgrade');
    const isolatedSettings = savedSettings((await showSettings(owner)).html);
    assert.deepEqual(isolatedSettings.ship,{origin:'https://ship.sm0ky.dev',audience:'dinkus-ship-sandbox',recipient:'ship-sandbox',generation:'test-generation-1',mode:'test'});
    assert.equal((await showSettings(owner,{payments_mode:'live'})).status,400);
    assert.equal((await sandboxPass('test-generation-1')).status,200,'refused live save did not change persisted TEST setting');
    const isolatedPkce = pkce();
    const isolatedPage = await request(runtime,owner,shipPath(isolatedPkce.challenge));
    assert.equal(isolatedPage.status,303);
    const isolatedBack = new URL(isolatedPage.headers.get('location'));
    assert.equal(isolatedBack.origin,'https://ship.sm0ky.dev');
    const isolatedToken = await shipToken({code:isolatedBack.searchParams.get('code'),code_verifier:isolatedPkce.verifier});
    assert.equal(isolatedToken.status,200);
    const isolatedBody = await isolatedToken.json();
    const isolatedClaims = JSON.parse(Buffer.from(isolatedBody.access_token.split('.')[1],'base64url').toString());
    assert.deepEqual([isolatedClaims.aud,isolatedClaims.scope,isolatedClaims.ship_generation],['dinkus-ship-sandbox','ship:labels','test-generation-1']);
    assert.equal((await shipToken({grant_type:'refresh_token',refresh_token:isolatedBody.refresh_token})).status,200);
    assert.equal((await request(runtime,owner,'/account/logout',{method:'POST'})).status,303);
    assert.deepEqual(await (await shipToken({grant_type:'refresh_token',refresh_token:legacyRefresh})).json(),{error:'invalid_grant'},'signing out of DinkusKit.com ends Ship\'s sign-in');
  } finally { await stopRuntime(runtime); }
});

test('Connect to DinkusKit through the routes: Commerce first, a key per plugin, settings read, Disconnect', async () => {
  const runtime = await startMerchantTestRuntime(); const owner = new Map();
  try {
    await signup(runtime,'plugin-owner@example.test',owner);
    const origin = 'https://plugin-connect.example.test';
    const paths = { commerce:['dinkus-commerce-emdash','r_gshdrqaldna3r7sn/settings'], payments:['dinkus-payments-emdash','r_3brsc2on3bu673rn/status'], ship:['dinkus-ship-emdash','r_ehdlg5cxkb3ffqvr/shipping'] };
    const form = async (jar,fields)=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,new URLSearchParams(fields).toString())});
    async function start(service) {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const [client, path] = paths[service]; const callback = `${origin}/_emdash/admin/plugins/${path}`;
      const response = await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service,site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})});
      const body = await response.json();
      if (response.status === 200) await request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify({version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service,site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at})});
      return { status: response.status, body, client, verifier, callback, path:`/account/connect?connection_id=${body.connection_id}` };
    }
    async function connect(service) {
      const c = await start(service); assert.equal(c.status,200,`${service} starts`);
      const page = await (await request(runtime,owner,c.path)).text();
      assert.match(page,/own store key/,`the approval page says ${service} gets its own key`);
      assert.equal((await request(runtime,owner,c.path,await form(owner,{action:'approve'}))).headers.get('location'),c.callback);
      const token = await request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:c.client,connection_id:c.body.connection_id,code_verifier:c.verifier})});
      assert.equal(token.status,200); return { ...c, issued: await token.json() };
    }
    const early = await start('payments'); assert.deepEqual([early.status, early.body], [409, { error: 'connect_commerce_first' }]);
    const commerce = await connect('commerce'); assert.equal(commerce.issued.access_token, undefined); assert.match(commerce.issued.store_key, /^dk_store_/);
    const siteId = commerce.issued.site_id;
    const sites = await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text();
    assert.match(sites,/plugin-connect\.example\.test/,'a store with only Commerce connected is on Your stores');
    assert.match(sites,/Commerce plugin: connected/); assert.match(sites,/Disconnect Commerce/); assert.match(sites,/Payments plugin: not connected/);
    assert.doesNotMatch(sites,/No store is connected yet/);
    const home=await (await request(runtime,owner,'/account')).text();
    assert.match(home,/Your store is connected/,'the account page counts a store Commerce alone connected'); assert.match(home,/plugin-connect\.example\.test/);
    const payments = await connect('payments'); assert.equal(payments.issued.site_id, siteId); assert.match(payments.issued.store_key, /^dk_store_/);
    const trade = (key,scope,audience)=>request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:siteId,scope,audience})});
    assert.equal((await trade(payments.issued.store_key,'payments:checkout','dinkus-payments')).status,200);
    assert.deepEqual(await (await trade(payments.issued.store_key,'commerce:settings','dinkuskit')).json(),{error:'scope_not_allowed'});
    const ship = await connect('ship'); assert.equal((await trade(ship.issued.store_key,'ship:admin','dinkus-ship')).status,200);
    // Commerce reads its settings itself.
    assert.equal((await request(runtime,owner,'/account/sites',await form(owner,{action:'checkout_settings',site_id:siteId,shipping_mode:'flat',shipping_amount:'4.00',payments_mode:'test'}))).status,200);
    assert.equal((await request(runtime,new Map(),'/__proof/payments-status',{method:'POST',body:JSON.stringify({site_id:siteId,body:{state:'ready',bindingRef:'bind_plugin_1',connectionEvidence:{provider:'stripe',accountRef:'acct_1PluginTest'}}})})).status,200);
    const settingsPass = (await (await trade(commerce.issued.store_key,'commerce:settings','dinkuskit')).json()).access_token;
    const read = await request(runtime,new Map(),'/api/commerce-settings',{headers:{authorization:`Bearer ${settingsPass}`}});
    assert.equal(read.status,200); const settings = await read.json();
    assert.deepEqual([settings.siteId,settings.commerceOrigin,settings.bindingRef,settings.shipping.amount.minor,settings.ship.audience],[siteId,origin,'bind_plugin_1','400','dinkus-ship']);
    assert.equal((await request(runtime,new Map(),'/api/commerce-settings')).status,401);
    // checkout-free-shipping-over-20261027: the owner's free-shipping amount, only for a Commerce that asks.
    const badOver = await (await request(runtime,owner,'/account/sites',await form(owner,{action:'checkout_settings',site_id:siteId,shipping_mode:'flat',shipping_amount:'4.00',shipping_free_over:'0',payments_mode:'test'}))).text();
    assert.match(badOver,/Enter the free-shipping amount in dollars/);
    const savedOver = await (await request(runtime,owner,'/account/sites',await form(owner,{action:'checkout_settings',site_id:siteId,shipping_mode:'flat',shipping_amount:'4.00',shipping_free_over:'75',payments_mode:'test'}))).text();
    assert.match(savedOver,/name="shipping_free_over"[^>]*value="75.00"/);
    // Above the largest amount: the amount error, and the saved settings stay as they were.
    const tooHigh = await (await request(runtime,owner,'/account/sites',await form(owner,{action:'checkout_settings',site_id:siteId,shipping_mode:'flat',shipping_amount:'4.00',shipping_free_over:'100000.01',payments_mode:'test'}))).text();
    assert.match(tooHigh,/Enter the free-shipping amount in dollars, like 75 or 75.00, up to 100000/);
    assert.doesNotMatch(tooHigh,/Only the owner of this business/);
    const asked = await (await request(runtime,new Map(),'/api/commerce-settings?shipping=free-over',{headers:{authorization:`Bearer ${settingsPass}`}})).json();
    assert.deepEqual([asked.shipping.revision,asked.shipping.freeOver],[2,{currency:'USD',minor:'7500'}]);
    const older = await (await request(runtime,new Map(),'/api/commerce-settings',{headers:{authorization:`Bearer ${settingsPass}`}})).json();
    assert.equal('freeOver' in older.shipping,false,'an older Commerce never sees it');
    // Disconnect stops only that plugin's key.
    assert.equal((await request(runtime,owner,'/account/sites',await form(owner,{action:'disconnect_plugin',site_id:siteId,plugin:'ship'}))).status,303);
    assert.deepEqual(await (await trade(ship.issued.store_key,'ship:admin','dinkus-ship')).json(),{error:'invalid_store_key'});
    assert.deepEqual(await (await trade(commerce.issued.store_key,'ship:orders','dinkus-ship')).json(),{error:'service_not_enabled'},'Disconnecting Ship turns Ship off');
    assert.equal((await trade(payments.issued.store_key,'payments:checkout','dinkus-payments')).status,200,'the other plugins keep their keys');
    assert.match(await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text(),/Ship plugin: not connected/);
  } finally { await stopRuntime(runtime); }
});

test('Ship connects a new store through the routes with no Commerce, and Your stores shows it', async () => {
  const runtime = await startMerchantTestRuntime(); const owner = new Map(), outsider = new Map();
  try {
    await signup(runtime,'ship-first-owner@example.test',owner); await signup(runtime,'ship-first-outsider@example.test',outsider);
    const origin = 'https://ship-first.example.test', client = 'dinkus-ship-emdash', callback = `${origin}/_emdash/admin/plugins/r_ehdlg5cxkb3ffqvr/shipping`;
    async function start() {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const response = await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service:'ship',site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})});
      assert.equal(response.status,200); const body = await response.json();
      const prove = () => request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify({version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service:'ship',site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at})});
      return { body, verifier, prove, path:`/account/connect?connection_id=${body.connection_id}` };
    }
    const approve = async (c,jar) => (await request(runtime,jar,c.path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,'action=approve')})).headers.get('location');
    const token = c => request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:client,connection_id:c.body.connection_id,code_verifier:c.verifier})});
    const unproven = await start(); assert.notEqual(await approve(unproven,owner),callback,'no store check, no store'); assert.equal((await token(unproven)).status,400);
    const ship = await start(); await ship.prove(); const twin = await start(); await twin.prove();
    const page = await (await request(runtime,owner,ship.path)).text();
    assert.match(page,/sending this store's paid orders to Ship/); assert.match(page,/registers the store's web address with your business/);
    assert.equal(await approve(ship,owner),callback);
    const issued = await (await token(ship)).json(); assert.match(issued.store_key,/^dk_store_/); assert.equal(issued.access_token,undefined);
    const trade = (scope,audience) => request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${issued.store_key}`},body:JSON.stringify({site_id:issued.site_id,scope,audience})});
    for (const scope of ['ship:admin','ship:orders']) assert.equal((await trade(scope,'dinkus-ship')).status,200,scope);
    for (const [scope,audience] of [['payments:checkout','dinkus-payments'],['commerce:settings','dinkuskit']]) assert.deepEqual(await (await trade(scope,audience)).json(),{error:'scope_not_allowed'});
    const sites = await (await request(runtime,owner,'/account/sites')).text();
    assert.match(sites,/ship-first\.example\.test/); assert.match(sites,/Ship plugin: connected/); assert.match(sites,/Disconnect Ship/); assert.match(sites,/Commerce plugin: not connected/);
    const conflict = await approve(twin,owner); assert.match(conflict,/error=origin_id_conflict/,'a second first Connect, opened before the store existed');
    assert.match(await (await request(runtime,owner,conflict)).text(),/Another plugin connected this store first\./);
    const theirs = await start(); await theirs.prove(); assert.equal(theirs.body.site_id,issued.site_id);
    assert.notEqual(await approve(theirs,outsider),callback,'another business cannot connect Ship to this store'); assert.equal((await token(theirs)).status,400);
    assert.equal((await trade('ship:orders','dinkus-ship')).status,200,'the owner keeps their key');
  } finally { await stopRuntime(runtime); }
});

test('Connect authority through the real Worker: a cancelled or replaced Connect never gets a key, and a key is handed over once', async () => {
  // Everything is read back over HTTP: the Worker owns its local D1 for the whole run.
  const runtime = await startMerchantTestRuntime(); const owner = new Map();
  try {
    await signup(runtime,'cancel-owner@example.test',owner);
    const origin = 'https://plugin-cancel.example.test', client = 'dinkus-commerce-emdash', callback = `${origin}/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings`;
    const form = async (jar,fields)=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,new URLSearchParams(fields).toString())});
    // Commerce's Connect as the plugin runs it: start, then its store-proof route answers with the receipt.
    async function start() {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const body = await (await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service:'commerce',site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})})).json();
      await request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify({version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service:'commerce',site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at})});
      return { body, verifier, path:`/account/connect?connection_id=${body.connection_id}` };
    }
    // Cancel, or a newer Connect, in the plugin: its store-proof route stops vouching for this one.
    const withdraw = c => request(runtime,new Map(),`/__proof/receipt?connection_id=${c.body.connection_id}`,{method:'DELETE'});
    const approve = async c => request(runtime,owner,c.path,await form(owner,{action:'approve'}));
    const exchange = async c => { const r = await request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:client,connection_id:c.body.connection_id,code_verifier:c.verifier})}); return { status:r.status, body:await r.json() }; };
    const sites = async (siteId) => (await request(runtime,owner,siteId ? `/account/sites?store=${siteId}&tab=plugins` : '/account/sites')).text();

    // Cancelled before the owner pressed Approve: Approve is refused, no store is made and no key is handed over.
    const cancelled = await start();
    assert.match(await (await request(runtime,owner,cancelled.path)).text(),/Approve commerce/);
    await withdraw(cancelled);
    const refused = await approve(cancelled);
    assert.equal(refused.status,303); assert.match(refused.headers.get('location'),/error=/);
    assert.deepEqual(await exchange(cancelled),{status:400,body:{error:'authorization_pending',interval:5}});
    assert.doesNotMatch(await sites(),/plugin-cancel\.example\.test/,'a cancelled Connect makes no store');

    // Connect again replaced a waiting Connect: only the newer one can be approved and redeemed.
    const first = await start(), second = await start();
    await withdraw(first);
    assert.match((await approve(first)).headers.get('location'),/error=/);
    assert.equal((await approve(second)).headers.get('location'),callback);
    assert.deepEqual(await exchange(first),{status:400,body:{error:'authorization_pending',interval:5}},'the replaced Connect gets no key');
    const issued = await exchange(second); assert.equal(issued.status,200); assert.match(issued.body.store_key,/^dk_store_/);
    const siteId = issued.body.site_id;
    const listed = await sites(siteId);
    assert.match(listed,/plugin-cancel\.example\.test/); assert.equal(listed.match(/Commerce plugin: connected/g)?.length,1,'one store, one Commerce key');
    // The key is handed over once: a second exchange, or the replaced Connect's verifier, gets nothing.
    assert.deepEqual(await exchange(second),{status:400,body:{error:'already_redeemed'}});
    assert.equal((await exchange({ ...second, verifier: first.verifier })).status,400);
    const trade = key => request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:siteId,scope:'commerce:settings',audience:'dinkuskit'})});
    assert.equal((await trade(issued.body.store_key)).status,200,'the one key handed over is the one DinkusKit.com knows');
  } finally { await stopRuntime(runtime); }
});

test('Connect authority through the real Worker: another business, a late exchange after Disconnect, a suspended business', async () => {
  const runtime = await startMerchantTestRuntime(); const owner = new Map(), other = new Map();
  // Change the local D1 the Worker is using, as an operator action would.
  const d1 = sql => { const r = spawnSync('node_modules/.bin/wrangler',['d1','execute','dinkuskit-merchant-local','--local','--persist-to',runtime.persistTo,'--config','wrangler.jsonc','--yes','--json','--command',sql],{encoding:'utf8'}); assert.equal(r.status,0,r.stderr); return JSON.parse(r.stdout).at(-1).results; };
  try {
    await signup(runtime,'authority-owner@example.test',owner);
    await signup(runtime,'authority-other@example.test',other);
    const origin = 'https://plugin-authority.example.test';
    const paths = { commerce:['dinkus-commerce-emdash','r_gshdrqaldna3r7sn/settings'], payments:['dinkus-payments-emdash','r_3brsc2on3bu673rn/status'] };
    const form = async (jar,fields)=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,new URLSearchParams(fields).toString())});
    async function start(service) {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const [client, path] = paths[service]; const callback = `${origin}/_emdash/admin/plugins/${path}`;
      const body = await (await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service,site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})})).json();
      await request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify({version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service,site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at})});
      return { body, client, verifier, path:`/account/connect?connection_id=${body.connection_id}` };
    }
    const approve = async (jar,c)=>request(runtime,jar,c.path,await form(jar,{action:'approve'}));
    const exchange = async c=>{ const r = await request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:c.client,connection_id:c.body.connection_id,code_verifier:c.verifier})}); return { status:r.status, body:await r.json() }; };
    const commerce = await start('commerce'); await approve(owner,commerce); const commerceKey = (await exchange(commerce)).body.store_key;
    const payments = await start('payments'); await approve(owner,payments); assert.equal((await exchange(payments)).status,200);
    const siteId = commerce.body.site_id;
    const keys = () => d1(`SELECT plugin FROM dinkuskit_plugin_key WHERE site_id = '${siteId}' ORDER BY plugin`).map(r => r.plugin);
    assert.deepEqual(keys(),['commerce','payments']);
    const trade = (key,scope,audience)=>request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:siteId,scope,audience})});

    // Another business cannot approve a Connect for this store, so no key is handed over.
    const foreign = await start('commerce');
    await approve(other,foreign);
    assert.deepEqual(await exchange(foreign),{status:400,body:{error:'authorization_pending',interval:5}});
    assert.equal((await trade(commerceKey,'payments:checkout','dinkus-payments')).status,200,'the owner\'s key still works');

    // A business suspended inside a settings pass's five minutes gets nothing, and no Payments call is made.
    assert.equal((await request(runtime,owner,'/account/sites',await form(owner,{action:'checkout_settings',site_id:siteId,shipping_mode:'free',payments_mode:'test'}))).status,200);
    await request(runtime,new Map(),'/__proof/payments-status',{method:'POST',body:JSON.stringify({site_id:siteId,body:{state:'ready',bindingRef:'bind_authority',connectionEvidence:{provider:'stripe',accountRef:'acct_1Authority'}}})});
    const pass = (await (await trade(commerceKey,'commerce:settings','dinkuskit')).json()).access_token;
    const read = () => request(runtime,new Map(),'/api/commerce-settings',{headers:{authorization:`Bearer ${pass}`}});
    const lastCall = async () => (await (await request(runtime,new Map(),`/__proof/payments-status-call?site_id=${siteId}`)).json()).token;
    assert.equal((await read()).status,200); const called = await lastCall(); assert.ok(called);
    const subject = `(SELECT account_subject FROM dinkuskit_store_identity WHERE site_id = '${siteId}')`;
    d1(`UPDATE dinkuskit_organization SET status = 'suspended' WHERE authority_subject = ${subject}`);
    const suspended = await read();
    assert.deepEqual([suspended.status, await suspended.json()],[403,{error:'store_suspended'}]);
    assert.equal(await lastCall(),called,'no Payments status call for a suspended store');
    assert.deepEqual(await (await trade(commerceKey,'commerce:settings','dinkuskit')).json(),{error:'store_suspended'});
    d1(`UPDATE dinkuskit_organization SET status = 'active' WHERE authority_subject = ${subject}`);
    assert.equal((await read()).status,200);

    // An approved Connect not yet picked up dies with Disconnect.
    const late = await start('commerce');
    assert.equal((await approve(owner,late)).status,303);
    assert.equal((await request(runtime,owner,'/account/sites',await form(owner,{action:'disconnect_plugin',site_id:siteId,plugin:'commerce'}))).status,303);
    assert.deepEqual(await exchange(late),{status:400,body:{error:'access_denied'}});
    assert.deepEqual(keys(),['payments'],'no Commerce key came back');
    assert.deepEqual(await (await trade(commerceKey,'payments:checkout','dinkus-payments')).json(),{error:'invalid_store_key'});
  } finally { await stopRuntime(runtime); }
});

test('Payments key authority through the real Worker: its own passes only, this store only, the owner only, and gone after Connect again or Disconnect', async () => {
  const runtime = await startMerchantTestRuntime(); const owner = new Map(), other = new Map();
  try {
    await signup(runtime,'payments-key-owner@example.test',owner);
    await signup(runtime,'payments-key-other@example.test',other);
    const paths = { commerce:['dinkus-commerce-emdash','r_gshdrqaldna3r7sn/settings'], payments:['dinkus-payments-emdash','r_3brsc2on3bu673rn/status'] };
    const form = async (jar,fields)=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,jar,new URLSearchParams(fields).toString())});
    // The plugin's Connect: start, then its store-proof route answers with the receipt.
    async function start(service, origin) {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const [client, path] = paths[service]; const callback = `${origin}/_emdash/admin/plugins/${path}`;
      const body = await (await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service,site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})})).json();
      await request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify({version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service,site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at})});
      return { body, client, verifier, path:`/account/connect?connection_id=${body.connection_id}` };
    }
    const approve = async (jar,c)=>request(runtime,jar,c.path,await form(jar,{action:'approve'}));
    const exchange = async c=>{ const r = await request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:c.client,connection_id:c.body.connection_id,code_verifier:c.verifier})}); return { status:r.status, body:await r.json() }; };
    const connect = async (service, origin, jar = owner) => { const c = await start(service, origin); await approve(jar,c); const issued = await exchange(c); assert.equal(issued.status,200,`${service} connects`); return issued.body; };
    const trade = async (key,siteId,scope,audience)=>{ const r = await request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:siteId,scope,audience})}); return { status:r.status, body:await r.json() }; };

    const north = 'https://payments-north.example.test', south = 'https://payments-south.example.test';
    const commerce = await connect('commerce', north), siteId = commerce.site_id;
    const payments = await connect('payments', north); assert.equal(payments.site_id, siteId);
    const key = payments.store_key;

    // Allowed: the Payments key gets a five-minute payments:checkout pass for its own store.
    const allowed = await trade(key,siteId,'payments:checkout','dinkus-payments');
    assert.equal(allowed.status,200); assert.equal(allowed.body.expires_in,300);
    const claims = JSON.parse(Buffer.from(allowed.body.access_token.split('.')[1],'base64url').toString());
    assert.deepEqual([claims.site_id, claims.scope, claims.aud], [siteId, 'payments:checkout', 'dinkus-payments']);

    // Forbidden scopes: nothing another plugin's key would get.
    for (const [scope, audience] of [['commerce:settings','dinkuskit'],['ship:orders','dinkus-ship'],['ship:admin','dinkus-ship'],['coupons:checkout','dinkus-coupons']])
      assert.deepEqual(await trade(key,siteId,scope,audience),{status:403,body:{error:'scope_not_allowed'}},`no ${scope} pass for the Payments key`);
    // payments:admin is never a store-key pass: only a signed-in owner gets one.
    assert.deepEqual(await trade(key,siteId,'payments:admin','dinkus-payments'),{status:400,body:{error:'invalid_request'}});

    // Cross-store: the key gets nothing for the owner's other store, nor that store's Payments key for this one.
    const southCommerce = await connect('commerce', south), southSite = southCommerce.site_id; assert.notEqual(southSite, siteId);
    const southPayments = await connect('payments', south);
    const crossed = await trade(key,southSite,'payments:checkout','dinkus-payments');
    assert.deepEqual(crossed,{status:403,body:{error:'site_mismatch'}});
    const crossedBack = await trade(southPayments.store_key,siteId,'payments:checkout','dinkus-payments');
    assert.deepEqual(crossedBack,{status:403,body:{error:'site_mismatch'}});

    // Not the owner: another business's Approve leaves the Connect waiting and hands over no key.
    const foreign = await start('payments', north);
    await approve(other, foreign);
    assert.deepEqual(await exchange(foreign),{status:400,body:{error:'authorization_pending',interval:5}});
    assert.equal((await trade(key,siteId,'payments:checkout','dinkus-payments')).status,200,'the owner\'s key still works');

    // Reassigned: Connect again hands Payments a new key, and the old one stops at once.
    const again = await connect('payments', north);
    assert.notEqual(again.store_key, key);
    assert.deepEqual(await trade(key,siteId,'payments:checkout','dinkus-payments'),{status:401,body:{error:'invalid_store_key'}});
    assert.equal((await trade(again.store_key,siteId,'payments:checkout','dinkus-payments')).status,200);

    // Revoked: Disconnect Payments stops its key; Commerce's key for the same store keeps working.
    assert.equal((await request(runtime,owner,'/account/sites',await form(owner,{action:'disconnect_plugin',site_id:siteId,plugin:'payments'}))).status,303);
    assert.deepEqual(await trade(again.store_key,siteId,'payments:checkout','dinkus-payments'),{status:401,body:{error:'invalid_store_key'}});
    assert.equal((await trade(commerce.store_key,siteId,'payments:checkout','dinkus-payments')).status,200);
    assert.equal((await trade(southPayments.store_key,southSite,'payments:checkout','dinkus-payments')).status,200,'the other store is untouched');
  } finally { await stopRuntime(runtime); }
});

test('Finish setup through the routes: approve once, Ship on, connected-to read, Disconnect needs Approve, uninstall cancels only its key', async () => {
  const runtime = await startMerchantTestRuntime(); const owner = new Map();
  try {
    await signup(runtime,'finish-owner@example.test',owner);
    const origin = 'https://finish-setup.example.test';
    const paths = { commerce:['dinkus-commerce-emdash','r_gshdrqaldna3r7sn/settings'], payments:['dinkus-payments-emdash','r_3brsc2on3bu673rn/status'], ship:['dinkus-ship-emdash','r_ehdlg5cxkb3ffqvr/shipping'] };
    const callbackFor = service => `${origin}/_emdash/admin/plugins/${paths[service][1]}`;
    const form = async fields=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:await accountForm(runtime,owner,new URLSearchParams(fields).toString())});
    const lookup = async (service, siteOrigin = origin) => request(runtime,new Map(),'/api/store-connections/lookup',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:paths[service][0],service,site_origin:siteOrigin,callback_uri:siteOrigin === origin ? callbackFor(service) : `${siteOrigin}/_emdash/admin/plugins/${paths[service][1]}`})});
    const finishShown = async (service, siteOrigin) => (await (await lookup(service, siteOrigin)).json()).finish_setup;
    async function start(service, { receipt = true, delay = 0 } = {}) {
      const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
      const client = paths[service][0], callback = callbackFor(service);
      const response = await request(runtime,new Map(),'/api/store-connections',{method:'POST',body:JSON.stringify({protocol_version:2,client_id:client,service,site_origin:origin,callback_uri:callback,code_challenge:challenge,code_challenge_method:'S256'})});
      assert.equal(response.status,200,`${service} starts`); const body = await response.json();
      if (receipt) await request(runtime,new Map(),'/__proof/receipt',{method:'POST',body:JSON.stringify({version:2,connection_id:body.connection_id,challenge:body.challenge,client_id:client,service,site_id:body.site_id,site_origin:origin,callback_uri:callback,code_challenge:challenge,expires_at:body.expires_at,...(delay ? {delay_ms:delay} : {})})});
      return { body, client, verifier, callback, path:`/account/connect?connection_id=${body.connection_id}` };
    }
    const finish = (c, verifier = c.verifier) => request(runtime,new Map(),'/api/store-connections/finish',{method:'POST',body:JSON.stringify({client_id:c.client,connection_id:c.body.connection_id,code_verifier:verifier})});
    const token = c => request(runtime,new Map(),'/api/store-connections/token',{method:'POST',body:JSON.stringify({client_id:c.client,connection_id:c.body.connection_id,code_verifier:c.verifier})});
    const approve = async c => { assert.equal((await request(runtime,owner,c.path,await form({action:'approve'}))).headers.get('location'),c.callback); const t = await token(c); assert.equal(t.status,200); return t.json(); };
    const notices = async () => (await request(runtime,new Map(),'/__proof/notice/take',{method:'POST',body:JSON.stringify({email:'finish-owner@example.test'})})).json();

    assert.equal(await finishShown('commerce'),false,'a store DinkusKit.com does not know shows Connect');
    assert.equal(await finishShown('payments'),false);
    const commerce = await approve(await start('commerce'));
    const siteId = commerce.site_id;
    const trade = (key,scope,audience)=>request(runtime,new Map(),'/api/store-passes',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:siteId,scope,audience})});

    // store-connect-approve-once-125: one Approve, then the store's other plugins finish setup themselves.
    assert.equal(await finishShown('payments'),true); assert.equal(await finishShown('ship'),true);
    assert.equal(await finishShown('payments','https://another-store.example.test'),false,'another store still connects with Approve');
    assert.deepEqual(await (await lookup('payments','http://bad')).json(),{error:'site_origin_must_be_https'},'the lookup checks the address like Connect does');
    const payments = await start('payments');
    assert.deepEqual(await (await finish(payments,randomBytes(32).toString('base64url'))).json(),{error:'invalid_grant'},'only the plugin that started it can finish it');
    const unproven = await start('payments',{receipt:false});
    assert.equal((await finish(unproven)).status,403,'the same store check as Approve: no receipt, no key');
    const joined = await finish(payments); assert.equal(joined.status,200);
    const paid = await joined.json();
    assert.equal(paid.site_id,siteId); assert.match(paid.store_key,/^dk_store_/); assert.equal(paid.token_type,'Bearer','Payments gets its 5-minute pass, as after Approve');
    assert.equal((await trade(paid.store_key,'payments:checkout','dinkus-payments')).status,200,'its Payments grant is on');
    assert.deepEqual(await (await finish(payments)).json(),{error:'not_pending'},'Finish setup works once');
    const mail = await notices();
    assert.equal(mail.length,1); assert.equal(mail[0].subject,'Dinkus Payments joined your store on DinkusKit');
    assert.match(mail[0].text,/finish-setup\.example\.test/); assert.match(mail[0].text,/press Disconnect for Dinkus Payments/); assert.match(mail[0].text,/\/account\/sites/);

    // store-connect-ship-on-at-setup-126: Finish setup in Ship also turns Ship on.
    assert.deepEqual(await (await trade(commerce.store_key,'ship:orders','dinkus-ship')).json(),{error:'service_not_enabled'});
    const ship = await (await finish(await start('ship'))).json(); assert.match(ship.store_key,/^dk_store_/); assert.equal(ship.access_token,undefined);
    assert.equal((await trade(ship.store_key,'ship:admin','dinkus-ship')).status,200);
    assert.equal((await trade(commerce.store_key,'ship:orders','dinkus-ship')).status,200,'Commerce sends orders to Ship once Ship connected');
    assert.match(await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text(),/Ship: On/);
    assert.equal((await notices())[0].subject,'Dinkus Ship joined your store on DinkusKit');

    // connect-shows-siblings-133: each plugin reads which business and plugins share the store.
    const connectionPass = async key => (await (await trade(key,'store:connection','dinkuskit')).json()).access_token;
    const read = await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${await connectionPass(ship.store_key)}`}});
    assert.equal(read.status,200); const connected = await read.json();
    assert.deepEqual([connected.site_origin,connected.plugins],[origin,['commerce','payments','ship']]); assert.equal(typeof connected.business,'string');
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${await connectionPass(paid.store_key)}`}})).status,200);
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${await connectionPass(commerce.store_key)}`}})).status,200);
    assert.equal((await request(runtime,new Map(),'/api/store-connection')).status,401);
    const settingsPass = (await (await trade(commerce.store_key,'commerce:settings','dinkuskit')).json()).access_token;
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${settingsPass}`}})).status,401,'a settings pass is not a connected-to pass');

    // connect-uninstall-cancels-key-134: a plugin's key cancels only itself.
    const cancel = (key, site = siteId) => request(runtime,new Map(),'/api/store-keys/cancel',{method:'POST',headers:{authorization:`Bearer ${key}`},body:JSON.stringify({site_id:site})});
    assert.deepEqual(await (await cancel(ship.store_key,'another-store')).json(),{error:'site_mismatch'});
    assert.equal((await trade(ship.store_key,'ship:admin','dinkus-ship')).status,200,'a refused cancel leaves the key working');
    assert.deepEqual(await (await cancel(await connectionPass(ship.store_key))).json(),{error:'invalid_store_key'},'a pass is not a key');
    const shipPassBefore = await connectionPass(ship.store_key), paymentsPassBefore = await connectionPass(paid.store_key);
    assert.deepEqual(await (await cancel(ship.store_key)).json(),{cancelled:true});
    assert.deepEqual(await (await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${shipPassBefore}`}})).json(),{error:'invalid_pass'},
      'a connected-to pass issued before the cancel reads nothing after it');
    const afterCancel = await (await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${paymentsPassBefore}`}})).json();
    assert.deepEqual(afterCancel.plugins,['commerce','payments'],'another plugin\'s pass still reads, without the cancelled plugin');
    assert.deepEqual(await (await trade(ship.store_key,'ship:admin','dinkus-ship')).json(),{error:'invalid_store_key'});
    assert.deepEqual(await (await cancel(ship.store_key)).json(),{error:'invalid_store_key'});
    assert.equal((await trade(commerce.store_key,'ship:orders','dinkus-ship')).status,200,'Ship stays on and the other keys keep working');
    assert.equal((await trade(paid.store_key,'payments:checkout','dinkus-payments')).status,200);
    assert.equal(await finishShown('ship'),true,'installing Ship again finishes setup as before');
    const reinstalled = await (await finish(await start('ship'))).json(); assert.match(reinstalled.store_key,/^dk_store_/);
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${shipPassBefore}`}})).status,401,
      'a pass from the cancelled key stays dead once a reinstall gives Ship a new key');
    await notices();

    // connect-finish-setup-disconnect-137: after Disconnect, only the owner's Approve brings the plugin back.
    const reinstalledPass = await connectionPass(reinstalled.store_key);
    assert.equal((await request(runtime,owner,'/account/sites',await form({action:'disconnect_plugin',site_id:siteId,plugin:'ship'}))).status,303);
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${reinstalledPass}`}})).status,401,
      'a connected-to pass issued before the Disconnect reads nothing after it');
    assert.deepEqual(await (await trade(commerce.store_key,'ship:orders','dinkus-ship')).json(),{error:'service_not_enabled'},'Disconnect turns Ship off');
    assert.equal(await finishShown('ship'),false,'a disconnected plugin shows Connect');
    const refused = await start('ship');
    assert.deepEqual([(await finish(refused)).status],[409]);
    assert.deepEqual(await (await finish(await start('ship'))).json(),{error:'owner_approval_required'});
    const approvedAgain = await approve(refused);
    assert.equal((await trade(approvedAgain.store_key,'ship:admin','dinkus-ship')).status,200,'the owner\'s Approve connects Ship and turns it on');
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${reinstalledPass}`}})).status,401,
      'a pass from the disconnected key stays dead once the owner\'s Approve gives Ship a new key');
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${await connectionPass(approvedAgain.store_key)}`}})).status,200);
    assert.equal(await finishShown('ship'),true,'and forgets the Disconnect');
    assert.deepEqual(await notices(),[],'no email when the owner approved it themselves');
    // Ship on with no Ship plugin key (uninstalled): Your stores still offers Disconnect Ship, and it turns Ship off.
    assert.deepEqual(await (await cancel(approvedAgain.store_key)).json(),{cancelled:true});
    const keyless = await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text();
    assert.match(keyless,/Ship plugin: not connected/); assert.match(keyless,/Ship: On/);
    assert.match(keyless,/name="plugin" value="ship"[\s\S]*?Disconnect Ship/,'a Disconnect Ship button while Ship is on');
    assert.equal((await request(runtime,owner,'/account/sites',await form({action:'disconnect_plugin',site_id:siteId,plugin:'ship'}))).status,303);
    assert.deepEqual(await (await trade(commerce.store_key,'ship:orders','dinkus-ship')).json(),{error:'service_not_enabled'},'Disconnect with no key still turns Ship off');
    assert.doesNotMatch(await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text(),/Disconnect Ship/);
    // The owner's Disconnect wins over a Finish setup already waiting on the store receipt: no key is issued.
    // Connect again with the owner's Approve replaces Commerce's key in place: a pass from the old key reads nothing.
    const commerceOldPass = await connectionPass(commerce.store_key);
    const commerceAgain = await approve(await start('commerce'));
    assert.deepEqual(await (await trade(commerce.store_key,'commerce:settings','dinkuskit')).json(),{error:'invalid_store_key'});
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${commerceOldPass}`}})).status,401,
      'a pass from a replaced key reads nothing');
    assert.equal((await request(runtime,new Map(),'/api/store-connection',{headers:{authorization:`Bearer ${await connectionPass(commerceAgain.store_key)}`}})).status,200);
    // The receipt read is slowed far past the Disconnect, so the Disconnect always lands while Finish setup waits.
    const inFlight = await start('payments',{delay:5000});
    let settled = false; const racing = finish(inFlight).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve,300));
    assert.equal((await request(runtime,owner,'/account/sites',await form({action:'disconnect_plugin',site_id:siteId,plugin:'payments'}))).status,303);
    assert.equal(settled,false,'the Disconnect landed while Finish setup was still reading the receipt');
    const lost = await racing;
    assert.equal(lost.status,409,'Finish setup is refused after the Disconnect');
    assert.equal((await lost.json()).store_key,undefined);
    assert.deepEqual(await (await trade(paid.store_key,'payments:checkout','dinkus-payments')).json(),{error:'invalid_store_key'},'the old key is gone');
    assert.match(await (await request(runtime,owner,`/account/sites?store=${siteId}&tab=plugins`)).text(),/Payments plugin: not connected/,'and no new one was made');
    assert.equal(await finishShown('payments'),false);
    // An owner's Revoke of Payments needs their Approve too.
    assert.equal((await request(runtime,owner,'/account/sites',await form({action:'revoke',site_id:siteId,service:'payments'}))).status,303);
    assert.equal(await finishShown('payments'),false);
    assert.deepEqual(await (await finish(await start('payments'))).json(),{error:'owner_approval_required'});
    // With no plugin connected at all, the store needs the owner's Approve again.
    for (const plugin of ['commerce','payments','ship']) await request(runtime,owner,'/account/sites',await form({action:'disconnect_plugin',site_id:siteId,plugin}));
    assert.equal(await finishShown('commerce'),false);
  } finally { await stopRuntime(runtime); }
});
