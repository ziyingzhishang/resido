/** core/paths.js — WI-198 ② / Resido 独立仓库与 npm 适配：数据根解析。
 *
 * 优先级：
 *   1. $RESIDO_DATA 或 $CL_DATA 环境变量
 *   2. <bridgeDir>/.data-root 指针文件（若 bridgeDir 与指针存在）
 *   3. <bridgeDir>/data（仅当 bridgeDir 目录在磁盘真实存在，兼容单测 tmpDir 与旧工作区）
 *   4. 默认用户数据根 ~/.dsh/contextledger/data（独立仓库 / npm 安装开箱即用，绝不写进仓库或 node_modules）
 *
 * 纯只读解析，缺失/损坏一律 fail-soft 回落（绝不阻断插件）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const _HERE = path.dirname(fileURLToPath(import.meta.url));

/** 默认用户数据根：
 *   - 优先使用已有 ~/.dsh/resido/data（若其中已存在 resido.db）
 *   - 若新目录尚未建库但旧路径 ~/.dsh/contextledger/data（含 ledger.db 或任意旧状态）已存在，自动沿用旧数据根确保零迁移、零丢数
 *   - 全新安装默认落入 ~/.dsh/resido/data
 */
export function defaultDataRoot() {
  const home = os.homedir();
  const residoRoot = path.join(home, ".dsh", "resido", "data");
  const legacyRoot = path.join(home, ".dsh", "contextledger", "data");
  try {
    if (fs.existsSync(path.join(residoRoot, "resido.db"))) return residoRoot;
    if (fs.existsSync(path.join(legacyRoot, "ledger.db")) || fs.existsSync(legacyRoot)) {
      return legacyRoot;
    }
  } catch { /* ignore */ }
  return residoRoot;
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
