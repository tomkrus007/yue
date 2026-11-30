/*
 * Coremail Stage 0：企业通讯录 oab:* 验证（只读）。
 *
 * 用法：
 *   1. 浏览器登录 https://mail.yuexiu-finance.com/（网页版，进到收件箱）。
 *   2. 打开 DevTools Console。
 *   3. 把【本文件的内容】整段复制进去回车（不是输入文件路径！）。
 *   4. 记录控制台输出的耗时、节点数、搜索结果与 sid 前缀。
 *
 * 也可以不用本文件，直接跑 scripts/coremail-probe/oab_rpc_probe.py（自动读 Chrome 会话）。
 *
 * 注意：
 *   - 不要外传完整 sid / Cookie；脚本只打印 sid 前 6 位。
 *   - 不要在这里调用写接口。
 *   - 若 Console 提示 "Don't paste code"，先手动输入 allow pasting 再粘贴。
 *
 * 参数结论（2026-11-30 实测，踩过的坑）：
 *   - searchEx 没有 searchKey 参数；必须带 dn + recursive + conditions，否则永远返回空。
 *   - getDirectories 的树里只有部门，成员要用 listEx 按 dn 拉，或用 searchEx/autoMatch 搜。
 *   - @type 合法值只有 U（内部用户）/ X（外部联系人）。
 */

(async () => {
  const findX = () => {
    const seen = new Set();
    const walk = (w) => {
      if (!w || seen.has(w)) return null;
      seen.add(w);
      try {
        if (w.X && typeof w.X.wmCall === 'function') return w.X;
      } catch (e) {}
      let frames = [];
      try {
        frames = Array.from(w.frames || []);
      } catch (e) {}
      for (const frame of frames) {
        try {
          const hit = walk(frame);
          if (hit) return hit;
        } catch (e) {
          // 跨域 frame 跳过
        }
      }
      return null;
    };
    return walk(window);
  };

  const X = findX();
  if (!X) {
    console.error(
      '未找到 X.wmCall：请确认已登录并进入收件箱（不是登录页），再重试。',
    );
    return;
  }

  const KEYWORD = 'peng.zhiqiang';
  const brief = (v, n = 3) => {
    const arr = (v && v.var) || v;
    if (!Array.isArray(arr)) return arr;
    return arr.slice(0, n);
  };

  console.log('已找到 X.wmCall；sid 前缀（不要外传）:', String(X.s || '').slice(0, 6));
  console.log('账号:', (X.C && X.C.user && (X.C.user.uid || X.C.user.email)) || '(unknown)');

  // 1) 全量组织树：depth 6 才能拿全（3 只有 746/3865），节点只有部门。
  let t = performance.now();
  const directories = await X.wmCall('oab:getDirectories', {
    recursive: true,
    attrIds: ['email'],
    needChildCount: true,
    depth: 6,
  });
  console.log('oab:getDirectories', Math.round(performance.now() - t) + 'ms');

  const roots = (directories && directories.var) ?? directories;
  let nodes = 0;
  const walkNode = (node) => {
    nodes += 1;
    (node.ou || []).forEach(walkNode);
  };
  (Array.isArray(roots) ? roots : []).forEach(walkNode);
  console.log('  根目录:', (roots || []).map((r) => `${r.id}=${r.name}`).join(' / '));
  console.log('  节点数:', nodes, '约', Math.round(JSON.stringify(directories).length / 1024) + 'KB');

  // 2) 全局搜索：dn + recursive 必填。
  t = performance.now();
  const search = await X.wmCall('oab:searchEx', {
    dn: 'a',
    recursive: true,
    conditions: [{ field: '@general', operator: 'contains', operand: KEYWORD }],
    limit: 20,
  });
  console.log(
    'oab:searchEx',
    Math.round(performance.now() - t) + 'ms',
    '命中:', ((search && search.var) || []).length,
    brief(search, 5),
  );

  // 3) 写信补全实际用的接口。
  t = performance.now();
  const auto = await X.wmCall('oab:autoMatch', {
    keyword: KEYWORD,
    limit: 5,
    returnLimit: 5,
    attrId: ['@id', '@type', 'email', 'true_name'],
  });
  console.log('oab:autoMatch', Math.round(performance.now() - t) + 'ms', brief(auto, 3));

  // 4) 按部门列直属成员：找一个非空部门。
  for (const dn of ['a/disable', 'group']) {
    try {
      const r = await X.wmCall('oab:listEx', {
        dn,
        returnAttrs: ['@id', '@type', 'email', 'true_name'],
        start: 0,
        limit: 3,
      });
      console.log(`oab:listEx dn=${dn} total=${r && r.total}`, brief(r, 3));
    } catch (e) {
      console.log(`oab:listEx dn=${dn} 失败:`, String((e && e.code) || e));
    }
  }

  // 5) 会话寿命检查：隔 5 / 15 / 30 分钟重新执行下面这一行，记录是否仍返回 S_OK。
  // await X.wmCall('oab:searchEx', {
  //   dn: 'a', recursive: true,
  //   conditions: [{ field: '@general', operator: 'contains', operand: KEYWORD }],
  //   limit: 1,
  // });
})();
