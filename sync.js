// Online sync for Trip Split (Firebase). Loaded only when firebase-config.js holds a config.
//
// The phone's own copy stays the one the app works on. `link.shadow` is the last version the server confirmed;
// anything that differs from it is an unsent change. That survives closing the app while offline.
// Each expense is its own document, so two people adding expenses never overwrite each other.
window.TripSync = function(host){
  const cfg = window.FIREBASE_CONFIG, on = !!(cfg && cfg.apiKey);
  const esc = host.esc, S = () => host.state();
  let fb = null, auth = null, db = null, user = null, phase = on ? 'loading' : 'off';
  let link = null;                       // {id, shadow:{meta, exp:{id:json}}}
  let trips = [], members = [], owner = '', msg = '', busy = false, mode = 'signin';
  const field = {email:'', pass:''};
  let unsubs = [], unsubList = null, srvMeta = null, srvExp = null, inflight = {}, flushT = 0, mergeT = 0, orphanT = 0;

  // ---- comparing versions
  const sorted = o => { const r = {}; Object.keys(o||{}).sort().forEach(k => r[k] = o[k]); return r; };
  // Cards and the money loaded on them share the expenses collection. Their split is empty, so versions before 5.0 skip them.
  function pack(e){
    if(e.kind==='card') return {kind:'card', name:String(e.name||''), mode:String(e.mode||''), payer:String(e.payer||''), cur:String(e.cur||''), amount:1, split:[]};
    if(e.kind==='load'){
      const l = {kind:'load', acct:String(e.acct||''), amount:+e.amount, cur:String(e.cur||''), payer:String(e.payer||''), date:String(e.date||''), split:[]};
      if(e.rate) l.rate = +e.rate;
      if(e.from) l.from = String(e.from);
      return l;
    }
    const r = {cat:String(e.cat||'Other'), desc:String(e.desc||''), amount:+e.amount, cur:String(e.cur||''), payer:String(e.payer||''),
      split:(Array.isArray(e.split)?e.split:[]).map(String), date:String(e.date||''), mode:String(e.mode||'')};
    if(e.rate) r.rate = +e.rate;
    if(e.shares) r.shares = sorted(e.shares);
    if(e.acct) r.acct = String(e.acct);
    if(e.orders) r.orders = sorted(e.orders);
    if(e.rest==='prop') r.rest = 'prop';
    return r;
  }
  const valid = e => e.amount>0 && isFinite(e.amount) && /^[A-Z]{3}$/.test(e.cur) && e.payer && (e.kind==='card' ? e.name : e.kind==='load' ? e.acct : e.split.length);
  const items = st => [...st.expenses, ...(st.extras||[])];
  const byId = (a,b) => a.id<b.id ? -1 : a.id>b.id ? 1 : 0;
  const parts = l => ({expenses:l.filter(e => !e.kind).sort(byId), extras:l.filter(e => e.kind).sort(byId)});
  const goodId = id => /^[A-Za-z0-9-]{1,60}$/.test(id);
  // The online trip can be edited by any member, so its values are checked like a backup file.
  const cleanMeta = d => ({name:typeof d.name==='string' && d.name ? d.name : 'Trip', currency:host.isCur(d.currency) ? d.currency : 'PHP',
    rates:sorted(host.cleanRates(d.rates)), people:[...new Set((Array.isArray(d.people)?d.people:[]).filter(p => typeof p==='string' && p))]});
  const metaOf = x => ({name:String(x.name||'Trip'), currency:String(x.currency), rates:sorted(x.rates), people:(x.people||[]).map(String)});
  const localExp = () => { const m = {}; items(S()).forEach(e => m[e.id] = JSON.stringify(pack(e))); return m; };

  function dirty(){
    if(!link) return {n:0};
    const l = localExp(), sh = link.shadow.exp, m = metaOf(S()), was = link.shadow.meta, patch = {};
    // Travellers and rates are sent as single additions and removals, so two phones can change them at the same time.
    if(m.name!==was.name) patch.name = m.name;
    const add = m.people.filter(p => !was.people.includes(p)), gone = was.people.filter(p => !m.people.includes(p));
    if(add.length) patch.add = add;
    if(gone.length) patch.gone = gone;
    const rates = {};
    new Set([...Object.keys(m.rates), ...Object.keys(was.rates)]).forEach(k => { if(m.rates[k]!==was.rates[k]) rates[k] = m.rates[k]===undefined ? null : m.rates[k]; });
    if(Object.keys(rates).length) patch.rates = rates;
    const set = Object.keys(l).filter(id => l[id]!==sh[id]), del = Object.keys(sh).filter(id => !(id in l));
    return {patch, set, del, l, n:set.length + del.length + (Object.keys(patch).length ? 1 : 0)};
  }

  // ---- sending
  const live = () => phase==='ready' && link && user && user.emailVerified && srvMeta && srvExp;
  function changed(){ if(link){ clearTimeout(flushT); flushT = setTimeout(flush, 400); } }
  function sendMeta(b, trip, p, stamp){
    const F = fb.firestore.FieldValue, u = {...stamp};
    if(p.name) u.name = p.name;
    Object.keys(p.rates||{}).forEach(k => u['rates.'+k] = p.rates[k]===null ? F.delete() : p.rates[k]);
    if(p.add) u.people = F.arrayUnion(...p.add);
    b.update(trip, u);
    if(p.gone) b.update(trip, {people:F.arrayRemove(...p.gone)});
  }
  function ackMeta(m, p){
    if(p.name) m.name = p.name;
    Object.keys(p.rates||{}).forEach(k => { if(p.rates[k]===null) delete m.rates[k]; else m.rates[k] = p.rates[k]; });
    m.people = [...m.people.filter(x => !(p.gone||[]).includes(x)), ...(p.add||[]).filter(x => !m.people.includes(x))];
  }
  function flush(){
    if(!live()) return;
    const d = dirty(), trip = db.collection('trips').doc(link.id), id0 = link.id, ops = [];
    const stamp = {by:user.email, at:fb.firestore.FieldValue.serverTimestamp()};
    if(Object.keys(d.patch).length) ops.push({key:'#meta', json:JSON.stringify(d.patch), run:b => sendMeta(b, trip, d.patch, stamp), ack:sh => ackMeta(sh.meta, d.patch)});
    d.set.forEach(id => ops.push({key:id, json:d.l[id], run:b => b.set(trip.collection('expenses').doc(id), {...JSON.parse(d.l[id]), ...stamp}), ack:sh => { sh.exp[id] = d.l[id]; }}));
    d.del.forEach(id => ops.push({key:id, json:'', run:b => b.delete(trip.collection('expenses').doc(id)), ack:sh => { delete sh.exp[id]; }}));
    const todo = ops.filter(o => inflight[o.key]!==o.json);
    for(let i=0; i<todo.length; i+=300){
      const part = todo.slice(i, i+300), b = db.batch();
      part.forEach(o => { inflight[o.key] = o.json; o.run(b); });
      const done = ok => part.forEach(o => { if(inflight[o.key]===o.json) delete inflight[o.key]; if(ok) o.ack(link.shadow); });
      b.commit().then(() => { if(link && link.id===id0){ done(true); msg = msg.indexOf('Could not save online')===0 ? '' : msg; host.save(); host.redraw(); } })
        .catch(e => { if(link && link.id===id0){ done(false); msg = 'Could not save online: '+why(e); host.redraw(); } });
    }
    host.redraw();
  }

  // ---- receiving
  function mergeList(base, mine, theirs){
    const gone = base.filter(p => !mine.includes(p)), added = mine.filter(p => !base.includes(p) && !theirs.includes(p));
    return [...theirs.filter(p => !gone.includes(p)), ...added];
  }
  function mergeMap(base, mine, theirs){
    const r = {};
    new Set([...Object.keys(mine), ...Object.keys(theirs)]).forEach(k => { const v = mine[k]===base[k] ? theirs[k] : mine[k]; if(v!==undefined) r[k] = v; });
    return sorted(r);
  }
  function merge(){
    if(!live()) return;
    const st = S(), sh = link.shadow;
    if(!srvMeta.pending){
      const r = srvMeta.v, m = metaOf(st);
      st.name = m.name===sh.meta.name ? r.name : m.name;
      st.currency = r.currency;                                     // cannot change while a trip is online
      st.rates = mergeMap(sh.meta.rates||{}, m.rates, r.rates);
      st.people = mergeList(sh.meta.people||[], m.people, r.people);
      sh.meta = r;
    }
    const l = localExp(), ids = new Set([...Object.keys(l), ...Object.keys(sh.exp), ...Object.keys(srvExp.docs)]), take = {}, drop = new Set();
    ids.forEach(id => {
      if(srvExp.pending.has(id)) return;
      const r = srvExp.docs[id];
      if(r===undefined && !(id in l) && inflight[id]==='') return;  // our own delete is still on its way
      if(l[id]===sh.exp[id] && l[id]!==r){ if(r===undefined) drop.add(id); else take[id] = r; }
      if(r===undefined) delete sh.exp[id]; else sh.exp[id] = r;
    });
    const all = items(st).filter(e => !drop.has(e.id)).map(e => { if(!(e.id in take)) return e; const x = {id:e.id, ...JSON.parse(take[e.id])}; delete take[e.id]; return x; });
    Object.keys(take).forEach(id => all.push({id, ...JSON.parse(take[id])}));
    Object.assign(st, parts(all));
    host.tidy(); host.save(); host.redraw(); flush();
    // Someone removed or renamed a person while another phone was offline: bring the name back so the totals still balance.
    clearTimeout(orphanT);
    orphanT = setTimeout(() => {
      if(!live()) return;
      const s = S(), miss = [...new Set(items(s).flatMap(e => [e.payer, ...e.split]))].filter(p => !s.people.includes(p));
      if(miss.length){ s.people.push(...miss); host.save(); flush(); host.redraw(); }
    }, 3000);
  }
  const mergeSoon = () => { clearTimeout(mergeT); mergeT = setTimeout(merge, 60); };
  function stop(){ unsubs.forEach(f => f()); unsubs = []; srvMeta = srvExp = null; inflight = {}; members = []; owner = ''; clearTimeout(mergeT); clearTimeout(orphanT); clearTimeout(flushT); }
  function listen(){
    stop(); if(!link || !db || !user || !user.emailVerified) return;
    const trip = db.collection('trips').doc(link.id), opt = {includeMetadataChanges:true};
    const lost = e => { msg = e.code==='permission-denied' ? 'This account can no longer open the online trip. Ask the owner to add '+user.email+'. Your copy on this phone is safe.' : 'Sync stopped: '+why(e); stop(); host.redraw(); };
    unsubs = [trip.onSnapshot(opt, s => {
      if(s.metadata.fromCache || !s.exists) return;                  // only trust what the server says
      const d = s.data(); members = (Array.isArray(d.members)?d.members:[]).map(String); owner = d.owner||'';
      srvMeta = {pending:s.metadata.hasPendingWrites, v:cleanMeta(d)}; mergeSoon();
    }, lost), trip.collection('expenses').onSnapshot(opt, s => {
      if(s.metadata.fromCache) return;
      const docs = {}, pending = new Set();
      s.docs.forEach(x => { if(!goodId(x.id)) return; if(x.metadata.hasPendingWrites){ pending.add(x.id); return; } const e = pack(x.data()); if(valid(e)) docs[x.id] = JSON.stringify(e); });
      srvExp = {docs, pending}; mergeSoon();
    }, lost)];
  }

  // ---- account
  const why = e => ({
    'auth/invalid-credential':'Wrong email or password.', 'auth/wrong-password':'Wrong email or password.', 'auth/user-not-found':'Wrong email or password.',
    'auth/email-already-in-use':'That email already has an account. Sign in instead.', 'auth/weak-password':'Use a password of at least 6 characters.',
    'auth/invalid-email':'That email address does not look right.', 'auth/too-many-requests':'Too many tries. Wait a few minutes and try again.',
    'auth/network-request-failed':'No internet connection.', 'auth/operation-not-allowed':'This way of signing in is not turned on in Firebase yet.',
    'auth/popup-closed-by-user':'The Google window was closed before finishing. Try again.', 'auth/cancelled-popup-request':'Try again.',
    'auth/popup-blocked':'The Google window was blocked. Allow pop-ups for this site, or use email and password.',
    'auth/unauthorized-domain':'This website is not on the allowed list in Firebase yet (Authentication, Settings, Authorized domains).',
    'permission-denied':'this account does not have access.', 'unavailable':'No internet connection.'
  })[e && e.code] || (e && e.message) || 'something went wrong.';
  function onUser(u){
    user = u; trips = []; if(unsubList){ unsubList(); unsubList = null; }
    if(u && u.emailVerified){
      unsubList = db.collection('trips').where('members','array-contains',u.email).onSnapshot(
        s => { trips = s.docs.map(d => ({id:d.id, name:String(d.data().name||'Untitled trip')})); host.redraw(); },
        e => { msg = 'Could not load your trips: '+why(e); host.redraw(); });
      listen();
    } else stop();
    host.redraw();
  }
  const load = src => new Promise((ok,no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('Could not load '+src)); document.head.appendChild(s); });
  async function start(){
    if(!on) return;
    try{
      await load('lib/firebase-app-compat.js');
      await Promise.all([load('lib/firebase-auth-compat.js'), load('lib/firebase-firestore-compat.js')]);
      fb = window.firebase; fb.initializeApp(cfg); auth = fb.auth(); db = fb.firestore();
      phase = 'ready'; auth.onAuthStateChanged(onUser);
    }catch(e){ phase = 'failed'; }
    host.redraw();
  }

  async function run(fn, fallback){
    if(busy) return; busy = true; msg = ''; host.draw();
    try{ await fn(); }catch(e){ msg = (fallback||'')+why(e); }
    busy = false; host.draw();
  }
  const signIn = () => {
    const email = field.email.trim();
    if(!email || !field.pass){ msg = 'Enter your email and password.'; host.draw(); return; }
    run(async () => {
      if(mode==='signup'){
        const c = await auth.createUserWithEmailAndPassword(email, field.pass);
        await c.user.sendEmailVerification();
        msg = 'Account created. Open the link we emailed to '+email+' (check spam too), then come back and tap "I verified my email".';
      } else await auth.signInWithEmailAndPassword(email, field.pass);
      field.pass = '';
    });
  };
  // Google has already verified the address, so no email is needed. Also rescues an account stuck on "verify your email".
  const google = () => run(async () => {
    const g = new fb.auth.GoogleAuthProvider(); g.setCustomParameters({prompt:'select_account'});
    await auth.signInWithPopup(g);
    field.pass = ''; onUser(auth.currentUser);
  });
  const upload = () => run(async () => {
    const st = S(), seen = new Set();
    st.expenses.forEach((e,i) => { if(!goodId(String(e.id)) || seen.has(e.id)) e.id = host.newId()+i; seen.add(e.id); });
    const meta = metaOf(st), ref = db.collection('trips').doc();
    await ref.set({...meta, owner:user.uid, members:[user.email], by:user.email, at:fb.firestore.FieldValue.serverTimestamp()});
    link = {id:ref.id, shadow:{meta, exp:{}}}; host.save(); listen();
    msg = 'This trip is now online. Add the emails of the people who should see it.';
  }, 'Could not put the trip online: ');
  const open = id => {
    const st = S();
    if(!link && (st.people.length || st.expenses.length) && !confirm('Replace the trip on this phone with the online one? Tap Cancel and make a Backup first if you want to keep it.')) return;
    if(link && dirty().n && !confirm('Some changes on this phone have not been sent yet and will be lost. Continue?')) return;
    run(async () => {
      const ref = db.collection('trips').doc(id), [t, x] = await Promise.all([ref.get({source:'server'}), ref.collection('expenses').get({source:'server'})]);
      const meta = cleanMeta(t.data()), exp = {}, list = [];
      x.docs.forEach(d => { const e = pack(d.data()); if(goodId(d.id) && valid(e)){ exp[d.id] = JSON.stringify(e); list.push({id:d.id, ...e}); } });
      stop(); link = {id, shadow:{meta, exp}};
      host.replace({...JSON.parse(JSON.stringify(meta)), ...parts(list)}); listen();
    }, 'Could not open the trip: ');
  };
  const setMembers = (fn, email, okMsg) => run(async () => {
    await db.collection('trips').doc(link.id).update({members:fb.firestore.FieldValue[fn](email)}); msg = okMsg;
  }, 'Could not change who has access: ');
  function unlink(){ stop(); link = null; msg = ''; }

  function act(a, t){
    if(a==='c-mode'){ mode = mode==='signin' ? 'signup' : 'signin'; msg = ''; host.draw(); }
    else if(a==='c-reset'){ const m = field.email.trim(); if(!m){ msg = 'Type your email first.'; host.draw(); return; } run(async () => { await auth.sendPasswordResetEmail(m); msg = 'Password reset email sent to '+m+'.'; }); }
    else if(a==='c-google') google();
    else if(a==='c-signout') run(() => auth.signOut());
    else if(a==='c-resend') run(async () => { await user.sendEmailVerification(); msg = 'Email sent again. Check your spam folder too.'; });
    else if(a==='c-verified') run(async () => { await auth.currentUser.reload(); await auth.currentUser.getIdToken(true); if(auth.currentUser.emailVerified) onUser(auth.currentUser); else msg = 'Not verified yet. Open the link in the email first.'; });
    else if(a==='c-upload') upload();
    else if(a==='c-open') open(t.dataset.id);
    else if(a==='c-rm'){ if(confirm('Remove '+t.dataset.e+' from this trip?')) setMembers('arrayRemove', t.dataset.e, t.dataset.e+' was removed.'); }
    else if(a==='c-unlink'){ if(confirm('Stop syncing on this phone? The trip stays here and online, but changes no longer travel between them.'+(dirty().n ? ' Some changes here have not been sent yet.' : ''))){ unlink(); host.save(); host.draw(); } }
  }
  function submit(f, form){
    if(f==='auth') signIn();
    if(f==='member'){
      const m = form.m.value.trim().toLowerCase();
      if(!/^\S+@\S+\.\S+$/.test(m)){ msg = 'Enter a valid email address.'; host.draw(); return; }
      form.m.blur(); setMembers('arrayUnion', m, m+' can now open this trip after creating an account with that email.');
    }
  }

  // ---- what the person sees
  function status(){
    if(!on || !link) return '';
    if(phase!=='ready') return phase==='loading' ? 'Connecting…' : 'Offline. Saved on this phone.';
    if(!user) return 'Not syncing. Sign in under More.';
    const n = dirty().n;
    if(!navigator.onLine) return n ? n+' change'+(n>1?'s':'')+' will sync when you are online' : 'Offline. Saved on this phone.';
    if(!unsubs.length) return 'Not syncing. See More.';
    return n ? 'Syncing…' : srvMeta && srvExp ? 'Synced online' : 'Connecting…';
  }
  function html(){
    if(!on) return '';
    const note = msg ? `<div class="cloud-msg" role="status">${esc(msg)}</div>` : '', dis = busy ? 'disabled' : '';
    const gbtn = `<button type="button" class="btn cloud-google" data-act="c-google" ${dis}>Continue with Google</button>`;
    let b;
    if(phase==='loading') b = '<p class="hint">Connecting…</p>';
    else if(phase==='failed') b = '<p class="hint">Online sync could not start. Open the app again when you have internet. Your trip is saved on this phone.</p>';
    else if(!user){
      const up = mode==='signup';
      b = `<p class="hint">Sign in so everyone on the trip sees the same expenses. Each person uses their own email.</p>
        <div class="card cloud-card">${gbtn}<p class="cloud-or">or use a password</p><form data-form="auth">
          <input type="email" data-cf="email" value="${esc(field.email)}" placeholder="Email" autocomplete="email" autocapitalize="off" aria-label="Email">
          <input type="password" data-cf="pass" value="${esc(field.pass)}" placeholder="${up?'Choose a password':'Password'}" autocomplete="${up?'new-password':'current-password'}" aria-label="Password">
          <button class="btn ghost" ${dis}>${up?'Create account':'Sign in'}</button></form>
        <div class="cloud-row"><button class="linkbtn" data-act="c-mode">${up?'I already have an account':'Create an account'}</button>${up?'':'<button class="linkbtn" data-act="c-reset">Forgot password</button>'}</div>${note}</div>`;
    } else if(!user.emailVerified){
      b = `<div class="card cloud-card"><p class="cloud-who">Open the link we emailed to <b>${esc(user.email)}</b>, then tap "I verified my email". No email? Use Google instead, with the same address.</p>
        ${gbtn}
        <div class="cloud-row"><button class="btn ghost small" data-act="c-verified" ${dis}>I verified my email</button><button class="btn ghost small" data-act="c-resend" ${dis}>Send again</button><button class="btn ghost small" data-act="c-signout">Sign out</button></div>${note}</div>`;
    } else {
      const own = owner===user.uid, others = trips.filter(t => !link || t.id!==link.id);
      b = `<div class="card cloud-card"><p class="cloud-who">Signed in as <b>${esc(user.email)}</b></p>`;
      if(link) b += `<p class="cloud-who">${esc(status())}</p><h3 class="h3">Who can open this trip</h3>
        <ul class="members">${members.map(m => `<li><span>${esc(m)}</span>${own && m!==user.email ? `<button class="linkbtn" data-act="c-rm" data-e="${esc(m)}">Remove</button>` : ''}</li>`).join('')}</ul>
        ${own ? `<form data-form="member" class="cloud-add"><input name="m" type="email" placeholder="Add someone's email" aria-label="Add someone's email" autocapitalize="off" autocomplete="off"><button class="btn small" ${dis}>Add</button></form>` : '<p class="cloud-who">Only the person who put it online can add or remove people.</p>'}`;
      else b += `<div class="cloud-row"><button class="btn small" data-act="c-upload" ${dis}>Put this trip online</button></div>`;
      if(others.length) b += `<h3 class="h3">${link ? 'Other online trips' : 'Or open an online trip'}</h3><ul class="members">${others.map(t => `<li><span>${esc(t.name)}</span><button class="btn small" data-act="c-open" data-id="${esc(t.id)}" ${dis}>Open</button></li>`).join('')}</ul>`;
      b += `<div class="cloud-row">${link ? '<button class="btn ghost small" data-act="c-unlink">Stop syncing</button>' : ''}<button class="btn ghost small" data-act="c-signout">Sign out</button></div>${note}</div>`;
    }
    return `<section><h2>Share online</h2>${b}</section>`;
  }
  window.addEventListener('online', () => { host.redraw(); changed(); });
  window.addEventListener('offline', () => host.redraw());
  return {start, changed, unlink, act, submit, status, html, input:(k,v) => { field[k] = v; }, linked:() => !!link,
    data:() => link, restore:x => { if(x && x.id && x.shadow && x.shadow.meta && x.shadow.exp) link = x; }};
};
