/** core/paths.js — WI-198 ② / Resido 独立仓库与 npm 适配：数据根解析。
 *
 * 优先级：
 *   1. $RESIDO_DATA 或 $CL_DATA 环境变量
 *   2. <bridgeDir>/.data-root 指针文件（若 bridgeDir 与指针存在）
 *   3. <bridgeDir>/data（仅当 bridgeDir 目录在磁盘真实存在，兼容单测 tmpDir 与旧工作区）
 *   4. 默认用户数据根：非 DSH 环境落入 ~/.resido/data，既有 DSH 存量库无损沿用 ~/.dsh/resido/data 或 ~/.dsh/contextledger/data
 *
 * 纯只读解析，缺失/损坏一律 fail-soft 回落（绝不阻断插件）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const _HERE = path.dirname(fileURLToPath(import.meta.url));

/** 默认用户数据根（DB 文件优先 + 宿主无关优先 + DSH 存量 100% 零迁移兼容）：
 *   1. DB 文件优先：~/.resido/data/resido.db → ~/.dsh/resido/data/resido.db → ~/.dsh/contextledger/data/ledger.db（防止空目录遮蔽存量旧库）
 *   2. 目录次之：~/.resido/data → ~/.dsh/resido/data → ~/.dsh/contextledger/data → ~/.dsh（落 ~/.dsh/resido/data）
 *   3. 全新非 DSH 环境：~/.resido/data（绝不凭空创建 ~/.dsh）
 */
export function defaultDataRoot(homeDir = os.homedir()) {
  const home = String(homeDir ?? "").trim() || os.homedir();
  const standaloneRoot = path.join(home, ".resido", "data");
  const dshDir = path.join(home, ".dsh");
  const dshResidoRoot = path.join(dshDir, "resido", "data");
  const dshLegacyRoot = path.join(dshDir, "contextledger", "data");
  try {
    // 1) 优先按真实 SQLite 数据库文件存在性判定，避免空目录或仅含配置文件的目录遮蔽存量旧库
    if (fs.existsSync(path.join(standaloneRoot, "resido.db"))) return standaloneRoot;
    if (fs.existsSync(path.join(dshResidoRoot, "resido.db"))) return dshResidoRoot;
    if (fs.existsSync(path.join(dshLegacyRoot, "ledger.db"))) return dshLegacyRoot;
    // 2) 均尚无库文件时按既有目录回落
    if (fs.existsSync(standaloneRoot)) return standaloneRoot;
    if (fs.existsSync(dshResidoRoot)) return dshResidoRoot;
    if (fs.existsSync(dshLegacyRoot)) return dshLegacyRoot;
    if (fs.existsSync(dshDir)) return dshResidoRoot;
  } catch { /* ignore */ }
  return standaloneRoot;
}

/** 默认 bridgeDir 推导：优先 $RESIDO_BRIDGE_DIR / $CL_BRIDGE_DIR，否则按当前包目录相对定位 contextledger-bridge（零硬编码个人路径）。 */
export function defaultBridgeDir(env = process.env) {
  if (env && (env.RESIDO_BRIDGE_DIR || env.CL_BRIDGE_DIR)) {
    return path.resolve(String(env.RESIDO_BRIDGE_DIR || env.CL_BRIDGE_DIR));
  }
  return path.resolve(_HERE, "..", "..", "..", "contextledger-bridge");
}

/** 规范化：真解（含 macOS /var→/private/var），不存在则递归解析最近的存在祖先。 */
function canonical(p) {
  try { return fs.realpathSync(p); } catch { /* 目标可能尚未创建 */ }
  const parent = path.dirname(p);
  if (parent === p) return p;
  return path.join(canonical(parent), path.basename(p));
}

/** 解析数据根（绝对路径）。 */
export function resolveDataRoot(bridgeDir, env = process.env) {
  const fromEnv = env && (env.RESIDO_DATA || env.CL_DATA);
  if (fromEnv) return canonical(path.resolve(String(fromEnv)));
  if (bridgeDir) {
    try {
      const ptr = path.join(bridgeDir, ".data-root");
      if (fs.existsSync(ptr)) {
        const raw = fs.readFileSync(ptr, "utf8").trim();
        if (raw) return canonical(path.resolve(path.isAbsolute(raw) ? raw : path.join(bridgeDir, raw)));
      }
    } catch { /* 指针不可读 → 回落 */ }
    try {
      if (fs.existsSync(bridgeDir)) {
        return canonical(path.join(bridgeDir, "data"));
      }
    } catch { /* ignore */ }
  }
  return canonical(defaultDataRoot());
}

/** 数据根下的路径拼接：dataPath(bridgeDir, "watch", "x.json")。 */
export function dataPath(bridgeDir, ...parts) {
  return path.join(resolveDataRoot(bridgeDir), ...parts);
}

/** 审计日志路径：bridgeDir 存在时写 <bridgeDir>/audit.jsonl（兼容单测/旧布局），否则落入数据根 audit.jsonl。 */
export function auditLogPath(bridgeDir, env = process.env) {
  if (bridgeDir) {
    try {
      if (fs.existsSync(bridgeDir)) return path.join(bridgeDir, "audit.jsonl");
    } catch { /* ignore */ }
  }
  return path.join(resolveDataRoot(bridgeDir, env), "audit.jsonl");
}
