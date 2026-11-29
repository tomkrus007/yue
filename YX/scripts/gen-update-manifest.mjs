#!/usr/bin/env node
/**
 * 生成 Tauri updater 的静态更新清单 `latest.json`，由 CI 的 manifest job 调用。
 *
 * 用法：
 *   node gen-update-manifest.mjs <产物目录> [输出文件]
 * 环境变量：
 *   UPDATE_TAG     发版 tag（如 v0.1.34），同时决定下载 URL 与 version
 *   UPDATE_NOTES   更新说明（可选，写入 notes）
 *
 * 产物目录里要有各平台下载下来的构建产物，本脚本扫描其中的 `*.sig`，
 * 按文件名推断平台键（darwin-aarch64 / windows-x86_64），读取签名内容，
 * 拼出 `latest.json`。URL 指向同一次 Release 的下载地址。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2] ?? '.'
const outFile = process.argv[3]
const tag = process.env.UPDATE_TAG ?? ''
const notes = process.env.UPDATE_NOTES ?? ''

if (!tag) {
  console.error('缺少 UPDATE_TAG（发版 tag）')
  process.exit(1)
}

const sigFiles = readdirSync(dir).filter((f) => f.endsWith('.sig'))
if (sigFiles.length === 0) {
  console.error(`在 ${dir} 里没有找到 .sig 文件，先确认构建产物已下载`)
  process.exit(1)
}

const platforms = {}
for (const sig of sigFiles) {
  const artifact = sig.replace(/\.sig$/, '')
  if (!statSync(join(dir, artifact)).isFile()) {
    console.error(`缺少签名对应的更新包：${artifact}`)
    process.exit(1)
  }
  platforms[inferPlatform(sig)] = {
    signature: readFileSync(join(dir, sig), 'utf8'),
    url: `https://github.com/tomkrus007/yue/releases/download/${tag}/${artifact}`,
  }
}

const manifest = {
  version: tag.replace(/^v/, ''),
  notes,
  pub_date: new Date().toISOString(),
  platforms,
}
const text = `${JSON.stringify(manifest, null, 2)}\n`

if (outFile) {
  writeFileSync(outFile, text)
  console.error(`已写出 ${outFile}`)
} else {
  process.stdout.write(text)
}

function inferPlatform(sig) {
  if (sig.endsWith('.app.tar.gz.sig')) return 'darwin-aarch64'
  if (sig.endsWith('.exe.sig')) return 'windows-x86_64'
  throw new Error(`无法从文件名推断平台：${sig}`)
}
