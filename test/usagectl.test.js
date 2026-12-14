'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

function makeResponse() {
    let resolve;
    const done = new Promise(r => { resolve = r; });
    const res = {
        statusCode: null,
        headers: {},
        body: null,
        status(code) { this.statusCode = code; return this; },
        set(name, value) { this.headers[name] = value; return this; },
        end(body) { this.body = body; resolve(this); return this; },
        render() { throw new Error('render inattendu'); },
    };
    return { res, done };
}

test('calcule l occupation sur les sessions et conserve l allumage séparément', async t => {
    const realNow = Date.now;
    const realExistsSync = fs.existsSync;
    const realWriteFileSync = fs.writeFileSync;
    const realRenameSync = fs.renameSync;
    let now = new Date(2026, 7, 31, 8, 0, 0, 0).getTime(); // lundi 08:00
    const writes = {};

    Date.now = () => now;
    fs.existsSync = p => String(p).endsWith('usagectl-cache.json') || String(p).endsWith('usagectl-presence.json') || String(p).endsWith('usagectl-logins.json')
        ? false
        : realExistsSync(p);
    fs.writeFileSync = (p, data, ...args) => {
        if (String(p).endsWith('usagectl-cache.json') || String(p).endsWith('usagectl-presence.json.tmp') || String(p).endsWith('usagectl-logins.json.tmp')) {
            writes[String(p)] = String(data);
            return;
        }
        return realWriteFileSync(p, data, ...args);
    };
    fs.renameSync = (from, to) => {
        if (String(from).endsWith('usagectl-presence.json.tmp') && String(to).endsWith('usagectl-presence.json')) {
            writes[String(to)] = writes[String(from)];
            delete writes[String(from)];
            return;
        }
        if (String(from).endsWith('usagectl-logins.json.tmp') && String(to).endsWith('usagectl-logins.json')) {
            writes[String(to)] = writes[String(from)];
            delete writes[String(from)];
            return;
        }
        return realRenameSync(from, to);
    };
    t.after(() => {
        Date.now = realNow;
        fs.existsSync = realExistsSync;
        fs.writeFileSync = realWriteFileSync;
        fs.renameSync = realRenameSync;
    });

    const nodeId = 'node//test-node';
    const meshId = 'mesh//salle-a';
    const powerEvents = [
        { time: new Date(2026, 7, 31, 8, 0, 0, 0), power: 1 },
        { time: new Date(2026, 7, 31, 12, 0, 0, 0), power: 0 },
    ];
    const db = {
        GetAllType(type, cb) {
            if (type === 'mesh') return cb(null, [{ _id: meshId, name: 'Salle A' }]);
            if (type === 'node') return cb(null, [{ _id: nodeId, meshid: meshId, name: 'PC-01', osdesc: 'Windows' }]);
            return cb(null, []);
        },
        powerfile: {
            find() {
                return {
                    sort() {
                        return { toArray: () => Promise.resolve(powerEvents) };
                    },
                };
            },
        },
    };
    const meshServer = {
        db,
        webserver: { wsagents: {} },
        AddEventDispatch() {},
        RemoveAllEventDispatch() {},
    };
    const plugin = require('../usagectl').usagectl({ parent: meshServer });
    const sent = [];
    const agent = {
        dbNodeKey: nodeId,
        dbMeshKey: meshId,
        agentInfo: { agentId: 4 },
        send(data) { sent.push(JSON.parse(data)); },
    };

    // MeshCentral charge le plugin alors que les agents peuvent être déjà
    // connectés : tous les nœuds doivent être amorcés immédiatement.
    plugin.server_startup();
    plugin.hook_processAgentData({ action: 'coreinfo', users: [] }, agent);
    now = new Date(2026, 7, 31, 9, 0, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: ['DOMAINE\\alice'] }, agent);
    const aliceLookup = sent[sent.length - 1];
    assert.equal(aliceLookup.action, 'msg');
    assert.equal(aliceLookup.type, 'console');
    assert.equal(aliceLookup.rights, 24);
    assert.match(aliceLookup.value, /WTSSessionInfo/);
    assert.match(aliceLookup.value, /getRawSessionAttribute/);
    assert.match(aliceLookup.value, /LastInputTime/);
    assert.match(aliceLookup.value, /CurrentTime/);
    assert.doesNotMatch(aliceLookup.value, /alice|DOMAINE/i);

    // MeshAgent n'annonce l'utilisateur qu'à 09:00. WTS indique une création
    // de session à 08:50:11, mais la dernière saisie — l'appui sur Entrée — a
    // eu lieu 11 secondes plus tôt et devient le vrai départ du chrono.
    // Le poste avance de trois secondes par rapport au serveur. CurrentTime
    // permet de recaler LogonTime et LastInputTime sur l'horloge serveur.
    plugin.hook_processAgentData({
        action: 'msg', type: 'console', sessionid: aliceLookup.sessionid,
        value: JSON.stringify([{ Domain: 'DOMAINE', Username: 'alice', SessionId: 4,
            LogonTime: new Date(2026, 7, 31, 8, 50, 14, 0).getTime(),
            LastInputTime: new Date(2026, 7, 31, 8, 50, 3, 0).getTime(),
            CurrentTime: new Date(2026, 7, 31, 9, 0, 3, 0).getTime() }]),
    }, agent);
    assert.equal(sent[sent.length - 1].type, 'ps');
    assert.equal(sent.filter(m => m.action === 'runcommands').length, 0);

    // Explorer peut démarrer pendant que Windows affiche encore « Bienvenue ».
    // LogonUI empêche alors de clôturer prématurément la mesure.
    const aliceSessionId = aliceLookup.sessionid;
    now = new Date(2026, 7, 31, 9, 9, 50, 0).getTime();
    plugin.hook_processAgentData({
        action: 'msg', type: 'userSessions', sessionid: aliceSessionId,
        data: [{ Domain: 'DOMAINE', Username: 'alice', SessionId: 4, State: 'Active' }],
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: aliceSessionId,
        value: JSON.stringify({
            1234: { cmd: 'C:\\Windows\\explorer.exe', user: 'DOMAINE\\alice' },
            4321: { cmd: 'C:\\Windows\\System32\\LogonUI.exe', user: 'SYSTEM' },
        }),
    }, agent);
    assert.equal(sent[sent.length - 1].type, 'psinfo');
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: aliceSessionId, pid: 1234,
        // Sous Windows, ProcessName peut être « explorer » sans l'extension.
        value: { processName: 'explorer', userName: 'DOMAINE\\alice', sessionId: 4, startTime: new Date(now).toISOString() },
    }, agent);
    const blockedResponse = makeResponse();
    plugin.handleAdminReq({ query: { action: 'loginTimes', weekStart: '2026-08-31' } }, blockedResponse.res, {});
    const blockedBody = JSON.parse((await blockedResponse.done).body);
    assert.equal(blockedBody.rows[0].count, 0);
    assert.equal(blockedBody.rows[0].pendingStage, 'waiting-windows-shell');

    // Deux contrôles consécutifs sans LogonUI/userinit confirment réellement le
    // bureau. La fin retenue est la seconde confirmation, pas le StartTime
    // précoce d'explorer.exe.
    now = new Date(2026, 7, 31, 9, 9, 55, 0).getTime();
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: aliceSessionId,
        value: JSON.stringify({ 1234: { cmd: 'C:\\Windows\\explorer.exe', user: 'DOMAINE\\alice' } }),
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: aliceSessionId, pid: 1234,
        value: { processName: 'explorer', userName: 'DOMAINE\\alice', sessionId: 4, startTime: new Date(2026, 7, 31, 9, 9, 50, 0).toISOString() },
    }, agent);
    const confirmingResponse = makeResponse();
    plugin.handleAdminReq({ query: { action: 'loginTimes', weekStart: '2026-08-31' } }, confirmingResponse.res, {});
    const confirmingBody = JSON.parse((await confirmingResponse.done).body);
    assert.equal(confirmingBody.rows[0].count, 0);
    assert.equal(confirmingBody.rows[0].pendingStage, 'confirming-desktop');

    now = new Date(2026, 7, 31, 9, 10, 0, 0).getTime();
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: aliceSessionId,
        value: JSON.stringify({ 1234: { cmd: 'C:\\Windows\\explorer.exe', user: 'DOMAINE\\alice' } }),
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: aliceSessionId, pid: 1234,
        value: { processName: 'explorer', userName: 'DOMAINE\\alice', sessionId: 4, startTime: new Date(2026, 7, 31, 9, 9, 50, 0).toISOString() },
    }, agent);

    now = new Date(2026, 7, 31, 11, 0, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: [] }, agent);
    now = new Date(2026, 7, 31, 12, 0, 0, 0).getTime();

    const { res, done } = makeResponse();
    plugin.handleAdminReq({ query: { action: 'salles', weekStart: '2026-08-31' } }, res, {});
    const response = await done;
    const body = JSON.parse(response.body);

    assert.equal(response.statusCode, 200);
    assert.equal(body.metric, 'loggedInSessions');
    assert.equal(body.salles.length, 1);
    assert.equal(body.salles[0].avgOnPct, 50);
    assert.equal(body.salles[0].avgOnMinutes, 120);
    assert.equal(body.salles[0].avgObservedMinutes, 240);
    assert.equal(body.salles[0].avgPowerPct, 100);
    assert.equal(body.salles[0].avgPowerMinutes, 240);

    const customResponse = makeResponse();
    plugin.handleAdminReq({ query: {
        action: 'salles', from: '2026-08-31', to: '2026-08-31',
        schoolHours: '1', meshid: meshId,
    } }, customResponse.res, {});
    const customBody = JSON.parse((await customResponse.done).body);
    assert.equal(customResponse.res.statusCode, 200);
    assert.equal(customBody.customRange, true);
    assert.equal(customBody.periodLabel, '31/08/2026 → 31/08/2026');
    assert.equal(customBody.salles.length, 1);
    assert.equal(customBody.salles[0].meshid, meshId);
    assert.equal(customBody.salles[0].avgOnPct, 50);

    const loginResponse = makeResponse();
    plugin.handleAdminReq({ query: { action: 'loginTimes', weekStart: '2026-08-31' } }, loginResponse.res, {});
    const loginBody = JSON.parse((await loginResponse.done).body);
    assert.equal(loginBody.timeout, null);
    assert.equal(loginBody.pluginVersion, '0.0.57');
    assert.equal(loginBody.measuredFrom, 'windows-last-input-or-interactive-logon');
    assert.equal(loginBody.rows[0].count, 1);
    assert.equal(loginBody.rows[0].lastMs, 20 * 60 * 1000);
    assert.equal(loginBody.rows[0].historyCount, 1);
    assert.equal(loginBody.rows[0].history[0].status, 'ready');
    assert.equal(loginBody.rows[0].history[0].source, 'windows-wts-input');
    assert.equal(loginBody.rows[0].history[0].username, 'DOMAINE\\alice');
    assert.equal(loginBody.rows[0].history[0].startAt, new Date(2026, 7, 31, 8, 50, 0, 0).getTime());
    assert.equal(loginBody.rows[0].history[0].durationMs, 20 * 60 * 1000);
    assert.equal(loginBody.rows[0].history[0].startReliable, true);
    assert.deepEqual(loginBody.globalStats, {
        avgMs: 20 * 60 * 1000,
        count: 1,
        devicesWithMeasurements: 1,
        devicesTotal: 1,
        roomsWithMeasurements: 1,
        roomsTotal: 1,
    });
    assert.equal(loginBody.roomStats.length, 1);
    assert.deepEqual(loginBody.roomStats[0], {
        id: meshId,
        name: 'Salle A',
        avgMs: 20 * 60 * 1000,
        count: 1,
        devicesWithMeasurements: 1,
        devicesTotal: 1,
    });

    const customLoginResponse = makeResponse();
    plugin.handleAdminReq({ query: {
        action: 'loginTimes', from: '2026-08-31', to: '2026-08-31', meshid: meshId,
    } }, customLoginResponse.res, {});
    const customLoginBody = JSON.parse((await customLoginResponse.done).body);
    assert.equal(customLoginBody.customRange, true);
    assert.equal(customLoginBody.filteredMeshid, meshId);
    assert.equal(customLoginBody.rows.length, 1);
    assert.equal(customLoginBody.globalStats.count, 1);

    // Une déconnexion agent clôt une session encore ouverte.
    now = new Date(2026, 7, 31, 13, 0, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: ['bob'] }, agent);
    const bobLookup = sent[sent.length - 1];
    assert.equal(bobLookup.type, 'console');
    now = new Date(2026, 7, 31, 13, 20, 0, 0).getTime();
    const pendingResponse = makeResponse();
    plugin.handleAdminReq({ query: { action: 'loginTimes', weekStart: '2026-08-31' } }, pendingResponse.res, {});
    const pendingBody = JSON.parse((await pendingResponse.done).body);
    assert.equal(pendingBody.rows[0].pendingMs, 20 * 60 * 1000);
    assert.equal(pendingBody.rows[0].pendingStage, 'waiting-logon-time');
    assert.equal(pendingBody.rows[0].history[0].status, 'pending');
    assert.equal(pendingBody.rows[0].history[0].username, 'bob');

    // Certaines versions de MeshAgent confirment explorer.exe sans fournir
    // startTime. On clôt alors à l'instant de détection, après validation de
    // l'utilisateur ou de la session, au lieu de laisser le chrono bloqué.
    plugin.hook_processAgentData({
        action: 'msg', type: 'console', sessionid: bobLookup.sessionid,
        value: JSON.stringify([{ Username: 'bob', SessionId: 5,
            LogonTime: new Date(2026, 7, 31, 13, 0, 0, 0).getTime() }]),
    }, agent);
    const bobSessionId = bobLookup.sessionid;
    const bobPowerShell = sent[sent.length - 1];
    assert.equal(bobPowerShell.action, 'runcommands');
    assert.match(bobPowerShell.cmds, /EventID=4624/);
    // Sur certains postes, WTS LogonTime est tardif. Le journal de sécurité
    // permet alors de retrouver un début antérieur et d'éviter un faux 1 s.
    plugin.hook_processAgentData({
        action: 'msg', type: 'runcommands', sessionid: bobPowerShell.sessionid,
        result: 'USAGECTL_LOGON_EVENT=2026-08-31T10:59:50.000Z\r\nUSAGECTL_CURRENT=2026-08-31T11:20:00.000Z',
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'userSessions', sessionid: bobSessionId,
        data: [{ Username: 'bob', SessionId: 5, State: 'Active' }],
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: bobSessionId,
        value: JSON.stringify({ 2345: { cmd: '"C:\\Windows\\explorer.exe"', user: 'bob' } }),
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: bobSessionId, pid: 2345,
        value: { processName: 'explorer', userName: 'bob', sessionId: 5 },
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: bobSessionId,
        value: JSON.stringify({ 2345: { cmd: '"C:\\Windows\\explorer.exe"', user: 'bob' } }),
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: bobSessionId, pid: 2345,
        value: { processName: 'explorer', userName: 'bob', sessionId: 5 },
    }, agent);
    const fallbackResponse = makeResponse();
    plugin.handleAdminReq({ query: { action: 'loginTimes', weekStart: '2026-08-31' } }, fallbackResponse.res, {});
    const fallbackBody = JSON.parse((await fallbackResponse.done).body);
    assert.equal(fallbackBody.rows[0].count, 2);
    assert.equal(fallbackBody.rows[0].partial, 0);
    assert.equal(fallbackBody.rows[0].incomplete, 0);
    assert.equal(fallbackBody.rows[0].lastMs, 20 * 60 * 1000 + 10 * 1000);
    assert.equal(fallbackBody.rows[0].history[0].status, 'ready');
    assert.equal(fallbackBody.rows[0].history[0].source, 'windows-event-4624');

    now = new Date(2026, 7, 31, 13, 21, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: [] }, agent);
    now = new Date(2026, 7, 31, 13, 30, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: ['charlie'] }, agent);
    const charlieLookup = sent[sent.length - 1];
    assert.equal(charlieLookup.type, 'console');
    now = new Date(2026, 7, 31, 13, 31, 0, 0).getTime();
    // Si WTS n'est pas disponible, le plugin retombe sur la commande Windows.
    plugin.hook_processAgentData({
        action: 'msg', type: 'console', sessionid: charlieLookup.sessionid,
        value: '[]',
    }, agent);
    const charliePowerShell = sent[sent.length - 1];
    assert.equal(charliePowerShell.action, 'runcommands');
    assert.match(charliePowerShell.cmds, /EventID=4624/);
    assert.match(charliePowerShell.cmds, /Win32_LogonSession/);
    assert.doesNotMatch(charliePowerShell.cmds, /Win32_LoggedOnUser|Associators of/);
    assert.ok(charliePowerShell.cmds.indexOf('Get-WinEvent') < charliePowerShell.cmds.indexOf('Get-CimInstance'));
    assert.doesNotMatch(charliePowerShell.cmds, /charlie/i);
    plugin.hook_processAgentData({
        action: 'msg', type: 'runcommands', sessionid: charliePowerShell.sessionid,
        result: 'USAGECTL_LOGON_NOT_FOUND',
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'userSessions', sessionid: charlieLookup.sessionid,
        data: [{ Username: 'charlie', SessionId: 6, State: 'Active' }],
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: charlieLookup.sessionid,
        value: JSON.stringify({ 3456: { cmd: 'C:\\Windows\\explorer.exe', user: 'charlie' } }),
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: charlieLookup.sessionid, pid: 3456,
        value: { processName: 'explorer', userName: 'charlie', sessionId: 6, startTime: new Date(now).toISOString() },
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'ps', sessionid: charlieLookup.sessionid,
        value: JSON.stringify({ 3456: { cmd: 'C:\\Windows\\explorer.exe', user: 'charlie' } }),
    }, agent);
    plugin.hook_processAgentData({
        action: 'msg', type: 'psinfo', sessionid: charlieLookup.sessionid, pid: 3456,
        value: { processName: 'explorer', userName: 'charlie', sessionId: 6, startTime: new Date(now).toISOString() },
    }, agent);

    const unavailableResponse = makeResponse();
    plugin.handleAdminReq({ query: { action: 'loginTimes', weekStart: '2026-08-31' } }, unavailableResponse.res, {});
    const unavailableBody = JSON.parse((await unavailableResponse.done).body);
    assert.equal(unavailableBody.rows[0].count, 2);
    assert.equal(unavailableBody.rows[0].partial, 0);
    assert.equal(unavailableBody.rows[0].failed, 1);
    assert.equal(unavailableBody.rows[0].incomplete, 1);
    assert.equal(unavailableBody.rows[0].history[0].status, 'start-unavailable');
    assert.equal(unavailableBody.rows[0].history[0].failureReason, 'not-found');
    assert.equal(unavailableBody.rows[0].history[0].startReliable, false);

    now = new Date(2026, 7, 31, 13, 32, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: [] }, agent);
    now = new Date(2026, 7, 31, 13, 35, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: ['dave'] }, agent);
    now = new Date(2026, 7, 31, 14, 0, 0, 0).getTime();
    plugin.HandleEvent(null, { action: 'nodeconnect', nodeid: nodeId, meshid: meshId, conn: 0 });
    plugin.HandleEvent(null, { action: 'stopped' });

    const presencePath = Object.keys(writes).find(p => p.endsWith('usagectl-presence.json'));
    assert.ok(presencePath);
    assert.doesNotMatch(writes[presencePath], /alice|bob|charlie|dave|DOMAINE/i);
    const stored = JSON.parse(writes[presencePath]);
    assert.deepEqual(stored.nodes[nodeId].events.map(e => e[1]), [0, 1, 0, 1, 0, 1, 0, 1, 0]);

    const loginPath = Object.keys(writes).find(p => p.endsWith('usagectl-logins.json'));
    assert.ok(loginPath);
    const storedLogins = JSON.parse(writes[loginPath]);
    assert.deepEqual(storedLogins.nodes[nodeId].events.map(e => e[3]), ['ready', 'ready', 'start-unavailable', 'agent-offline']);
    assert.deepEqual(storedLogins.nodes[nodeId].events.map(e => e[4]), ['windows-wts-input', 'windows-event-4624', 'meshagent-session', 'meshagent-session']);
    assert.deepEqual(storedLogins.nodes[nodeId].events.map(e => e[6]), ['DOMAINE\\alice', 'bob', 'charlie', 'dave']);
});

test('limite les calculs à la sélection de salles ou de postes', async t => {
    const realNow = Date.now;
    const realExistsSync = fs.existsSync;
    const realWriteFileSync = fs.writeFileSync;
    const realRenameSync = fs.renameSync;
    const pluginFile = p => /usagectl-(cache|presence|logins)\.json(\.tmp)?$/.test(String(p));
    let now = new Date(2026, 7, 31, 8, 0, 0, 0).getTime(); // lundi 08:00
    Date.now = () => now;
    fs.existsSync = p => pluginFile(p) ? false : realExistsSync(p);
    fs.writeFileSync = (p, ...args) => pluginFile(p) ? undefined : realWriteFileSync(p, ...args);
    fs.renameSync = (from, to) => pluginFile(from) ? undefined : realRenameSync(from, to);
    t.after(() => {
        Date.now = realNow;
        fs.existsSync = realExistsSync;
        fs.writeFileSync = realWriteFileSync;
        fs.renameSync = realRenameSync;
    });

    const meshA = 'mesh//salle-a', meshB = 'mesh//salle-b';
    const nodes = [
        { _id: 'node//a1', meshid: meshA, name: 'PC-A1', osdesc: 'Windows' },
        { _id: 'node//a2', meshid: meshA, name: 'PC-A2', osdesc: 'Windows' },
        { _id: 'node//b1', meshid: meshB, name: 'PC-B1', osdesc: 'Windows' },
    ];
    const db = {
        GetAllType(type, cb) {
            if (type === 'mesh') return cb(null, [{ _id: meshA, name: 'Salle A' }, { _id: meshB, name: 'Salle B' }]);
            if (type === 'node') return cb(null, nodes);
            return cb(null, []);
        },
        powerfile: { find() { return { sort() { return { toArray: () => Promise.resolve([{ time: new Date(2026, 7, 31, 8, 0, 0, 0), power: 1 }]) }; } }; } },
    };
    const meshServer = { db, webserver: { wsagents: {} }, AddEventDispatch() {}, RemoveAllEventDispatch() {} };
    const plugin = require('../usagectl').usagectl({ parent: meshServer });
    const agent = n => ({ dbNodeKey: n._id, dbMeshKey: n.meshid, agentInfo: { agentId: 0 }, send() {} });
    plugin.server_startup();
    nodes.forEach(n => plugin.hook_processAgentData({ action: 'coreinfo', users: [] }, agent(n)));
    // PC-A1 occupé de 8h à 10h, PC-A2 de 8h à 12h, PC-B1 jamais.
    plugin.hook_processAgentData({ action: 'coreinfo', users: ['alice'] }, agent(nodes[0]));
    plugin.hook_processAgentData({ action: 'coreinfo', users: ['bob'] }, agent(nodes[1]));
    now = new Date(2026, 7, 31, 10, 0, 0, 0).getTime();
    plugin.hook_processAgentData({ action: 'coreinfo', users: [] }, agent(nodes[0]));
    now = new Date(2026, 7, 31, 12, 0, 0, 0).getTime();

    async function ask(query) {
        const { res, done } = makeResponse();
        plugin.handleAdminReq({ query }, res, {});
        const response = await done;
        assert.equal(response.statusCode, 200, response.body);
        return JSON.parse(response.body);
    }
    const week = { weekStart: '2026-08-31' };

    const all = await ask({ action: 'salles', ...week });
    assert.deepEqual(all.salles.map(s => s.name), ['Salle A', 'Salle B']);
    assert.equal(all.salles[0].avgOnPct, 75);
    assert.equal('prevWeekAvailable' in all, false);
    assert.equal('deltaRel' in all.salles[0], false);

    const onlyB = await ask({ action: 'salles', meshids: meshB, ...week });
    assert.deepEqual(onlyB.salles.map(s => s.name), ['Salle B']);

    const twoRooms = await ask({ action: 'salles', meshids: meshA + ',' + meshB, ...week });
    assert.equal(twoRooms.salles.length, 2);

    const oneNode = await ask({ action: 'salles', meshid: meshA, nodeids: 'node//a1', ...week });
    assert.equal(oneNode.salles.length, 1);
    assert.equal(oneNode.salles[0].nodes, 1);
    assert.equal(oneNode.salles[0].avgOnPct, 50);

    const detail = await ask({ action: 'salleDetail', meshid: meshA, nodeids: 'node//a2', ...week });
    assert.deepEqual(detail.nodes.map(n => n.name), ['PC-A2']);
    assert.equal(detail.nodes[0].onPct, 100);

    const heat = await ask({ action: 'heatmap', meshid: 'all', meshids: meshB, ...week });
    assert.equal(heat.nodesCount, 1);
    assert.equal(heat.salles.length, 2, 'le menu des salles reste complet');

    const top = await ask({ action: 'topPostes', meshid: meshA, nodeids: 'node//a1,node//a2', ...week });
    assert.deepEqual(top.top.map(n => n.name), ['PC-A2', 'PC-A1']);

    const hors = await ask({ action: 'horsHeures', meshid: 'all', nodeids: 'node//b1', ...week });
    assert.deepEqual(hors.nodes.map(n => n.name), ['PC-B1']);

    const rolling = await ask({ action: 'salles', from: '2026-08-31', to: '2026-08-31', schoolHours: '1', meshid: meshA, nodeids: 'node//a1' });
    assert.equal(rolling.salles.length, 1);
    assert.equal(rolling.salles[0].nodes, 1);
    assert.equal(rolling.salles[0].avgOnPct, 50);

    const rollingDetail = await ask({ action: 'salleDetail', from: '2026-08-31', to: '2026-08-31', schoolHours: '1', meshid: meshA, nodeids: 'node//a1' });
    assert.deepEqual(rollingDetail.nodes.map(n => n.name), ['PC-A1']);

    const period = { from: '2026-08-31', to: '2026-08-31', schoolHours: '1' };
    const rollingTop = await ask({ action: 'topPostes', ...period });
    assert.deepEqual(rollingTop.top.map(n => n.name), ['PC-A2', 'PC-A1', 'PC-B1']);
    assert.equal(rollingTop.total, 3);
    assert.equal(rollingTop.top[0].onPct, 100);
    assert.equal(rollingTop.periodLabel, '31/08/2026 → 31/08/2026');
    const rollingTopOne = await ask({ action: 'topPostes', meshid: meshA, nodeids: 'node//a1', ...period });
    assert.deepEqual(rollingTopOne.top.map(n => n.name), ['PC-A1']);
    assert.equal(rollingTopOne.total, 1);
    assert.equal((await ask({ action: 'topPostes', ...week })).total, 3);

    const logins = await ask({ action: 'loginTimes', nodeids: 'node//b1', ...week });
    assert.deepEqual(logins.rows.map(r => r.name), ['PC-B1']);
    const loginRooms = await ask({ action: 'loginTimes', meshids: meshA + ',' + meshB, ...week });
    assert.equal(loginRooms.rows.length, 3);
});
