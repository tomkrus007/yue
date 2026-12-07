// 在 YX/ 执行；目录下载的遍历、落盘子目录、失败隔离与取消回归，不访问生产服务。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

const calls = [], listed = [], requested = [], written = new Map();
let account = 'account-a', tree = {}, fetchHook = () => {};
const body = text => new Response(text, { headers: { 'Content-Length': String(Buffer.byteLength(text)) } });

const dependencies = {
  '@tauri-apps/api/core': { invoke: async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'attachment_download_chunk') {
      assert.ok(args instanceof Uint8Array, '下载分片必须走原始字节通道');
      const id = options.headers['x-download-id'];
      const offset = Number(options.headers['x-download-offset']);
      assert.equal(offset, written.get(id) || 0, '分片偏移必须连续');
      written.set(id, offset + args.byteLength);
      return offset + args.byteLength;
    }
    if (command === 'attachment_download_commit') return { id: args.id, path: '/下载/YX/' + args.id };
  } },
  '@tauri-apps/plugin-http': { fetch: async (url, options) => {
    requested.push({ url, options });
    const next = fetchHook(url);
    if (next instanceof Error || typeof next === 'string') throw next;
    return next;
  } },
  './auth': { authService: { getCurrentUserId: () => account, refreshToken: async () => 'fresh' } },
  './disk-client': { diskClient: { getDownloadUrl: fileId => 'https://streamapi.example/openapi/stream/download?fileId=' + fileId + '&access_token=secret' } },
  './disk-pan': {
    listDir: async id => { listed.push({ id, shared: false }); return tree[id] || [] },
    listSharedDir: async (id, shareId) => { listed.push({ id, shareId, shared: true }); return tree[id] || [] },
    sharedDownloadUrl: async (fileId, shareId) => 'https://zs3.example/' + fileId + '?share=' + shareId,
    downloadUrl: async fileId => 'https://pan-sign.example/' + fileId,
  },
  './im/transfers': { readResponse: async (response, signal, write) => {
    const reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return received;
      await write(chunk.value);
      received += chunk.value.byteLength;
    }
  } },
};

const m = { exports: {} };
new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync('src/services/disk-download.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(id => dependencies[id], m, m.exports);
const api = m.exports;

const beginCalls = () => calls.filter(c => c.command === 'attachment_download_begin');

(async () => {
  // 1) 递归遍历 + 相对子目录 + 权限过滤
  tree = {
    root: [
      { id: 'f1', name: 'a.txt', type: 'F', size: 4 },
      { id: 'd1', name: '子目录', type: 'D' },
      { id: 'd2', name: '空目录', type: 'D' },
      { id: 'f2', name: '不给下载.txt', type: 'F', permissions: { downloadable: false } },
      { id: 'd3', name: '无权目录', type: 'D', permissions: { readable: false } },
    ],
    d1: [{ id: 'f3', name: 'b.txt', type: 'F', size: 3 }],
    d2: [],
  };
  fetchHook = url => url.includes('fileId=f1') ? body('aaaa') : url.includes('fileId=f3') ? body('bbb') : new Response(null, { status: 404 });
  const found = [], progress = [];
  const result = await api.downloadDiskTree({ id: 'root', name: '资料' }, {
    signal: new AbortController().signal,
    onFound: count => found.push(count),
    onProgress: p => progress.push(p),
  });
  assert.equal(result.folder, '资料');
  assert.equal(result.files, 2);
  assert.equal(result.failed.length, 0);
  assert.deepEqual([...new Set(listed.map(x => x.id))], ['root', 'd1', 'd2'], '应遍历目录树，跳过无权目录');
  assert.ok(!listed.some(x => x.id === 'd3'), '不可读目录不能继续下钻');
  assert.deepEqual(beginCalls().map(c => c.args.subdir), ['资料', '资料/子目录']);
  assert.ok(beginCalls().every(c => c.args.total === 4 || c.args.total === 3), '应把 Content-Length 传给落盘命令');
  assert.equal(calls.filter(c => c.command === 'attachment_download_commit').length, 2);
  assert.equal(progress.at(-1).done, 2);
  assert.equal(progress.at(-1).total, 2);

  // 2) 单文件失败不中断整棵树；错误文本不得泄露带 token 的请求地址
  calls.length = 0; requested.length = 0; written.clear();
  // f1 的两个候选地址（openapi stream / pan 签名）都网络失败：兜底失败后仍要报被脱敏的原因，
  // 不能被后面的 HTTP 状态覆盖成「HTTP 500」而丢掉真正的问题。
  fetchHook = url => {
    if (url.includes('f1')) return 'error sending request for url (https://streamapi.example/openstream?access_token=secret)';
    if (url.includes('f3')) return body('bbb');
    return new Response(null, { status: 500 });
  };
  const partial = await api.downloadDiskTree({ id: 'root', name: '资料' }, { signal: new AbortController().signal });
  assert.equal(partial.files, 1);
  assert.equal(partial.failed.length, 1);
  assert.match(partial.failed[0].error, /\[请求地址\]/);
  assert.ok(!partial.failed[0].error.includes('secret'), '失败原因不能带 access_token');

  // 3) 共享目录：列目录与取下载地址都带分享 id
  calls.length = 0; listed.length = 0; requested.length = 0; written.clear();
  tree = { sroot: [{ id: 'sf', name: 'c.txt', type: 'F' }] };
  fetchHook = () => body('c');
  await api.downloadDiskTree({ id: 'sroot', name: '分享目录' }, { shareId: 's1', signal: new AbortController().signal });
  assert.ok(listed.every(x => x.shared && x.shareId === 's1'));
  assert.match(requested.at(-1).url, /^https:\/\/zs3\.example\/sf\?share=s1$/);
  assert.equal(beginCalls()[0].args.subdir, '分享目录');

  // 4) 根目录名带路径分隔符时只取叶子，避免逃出下载目录
  calls.length = 0; written.clear();
  tree = { x: [{ id: 'xf', name: 'd.txt', type: 'F' }] };
  fetchHook = () => body('d');
  const leaf = await api.downloadDiskTree({ id: 'x', name: '../../逃逸' }, { signal: new AbortController().signal });
  assert.equal(leaf.folder, '逃逸');

  // 5) 取消：写入过程中 abort，应取消落盘并抛「下载已取消」
  calls.length = 0; written.clear();
  tree = { y: [{ id: 'yf', name: 'e.txt', type: 'F' }] };
  fetchHook = () => body('eeee');
  const controller = new AbortController();
  await assert.rejects(() => api.downloadDiskTree({ id: 'y', name: '取消目录' }, {
    signal: controller.signal,
    onProgress: p => { if (p.received > 0) controller.abort(); },
  }), /已取消/);
  assert.ok(calls.some(c => c.command === 'attachment_download_cancel'), '取消后必须清理临时文件');

  // 6) 账号切换：下载中不得继续写盘
  calls.length = 0; written.clear();
  tree = { z: [{ id: 'zf', name: 'f.txt', type: 'F' }] };
  fetchHook = () => body('ffff');
  const switched = api.downloadDiskTree({ id: 'z', name: '切换目录' }, {
    signal: new AbortController().signal,
    onProgress: p => { if (p.received > 0) account = 'account-b'; },
  });
  await assert.rejects(() => switched, /账号已切换/);
  assert.ok(calls.some(c => c.command === 'attachment_download_cancel'));

  console.log('check-disk-download: ok');
})().catch(error => { console.error(error); process.exit(1); });
