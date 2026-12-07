/** core/paths.js — WI-198 ②：数据根解析（与 cl.py `resolve_data_root` 同源同序）。
 *
 * 优先级：$CL_DATA > <bridgeDir>/.data-root 指针文件 > <bridgeDir>/data
 *
 * 目的：运行期数据（events / 快照 / 缓存 / watch 态 / 日志）不再落在插件源码树里，
 * 既不进版本库，也不会被插件升级、打包或备份连带搬运。
 * 纯只读解析，缺失/损坏一律 fail-soft 回落旧路径（绝不因分居失败而阻断插件）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const _HERE = path.dirname(fileURLToPath(import.meta.url));

/** 默认 bridgeDir 推导：优先 $CL_BRIDGE_DIR，否则按当前包目录相对定位同工作区 contextledger-bridge（零硬编码个人路径）。 */
export function defaultBridgeDir(env = process.env) {
  if (env && env.CL_BRIDGE_DIR) return path.resolve(String(env.CL_BRIDGE_DIR));
  return path.resolve(_HERE, "..", "..", "..", "contextledger-bridge");
}

/** 规范化：真解（含 macOS /var→/private/var），不存在则递归解析最近的存在祖先。
 *  与 Python `Path.resolve()` 语义对齐 —— 两语言必须给出同一个字符串，否则同一份
 *  数据会被当成两个目录（见 tests/test_data_root.py::test_11_js_py_parity）。 */
function canonical(p) {
  try { return fs.realpathSync(p); } catch { /* 目标可能尚未创建 */ }
  const parent = path.dirname(p);
  if (parent === p) return p;
  return path.join(canonical(parent), path.basename(p));
}

/** 解析数据根（绝对路径）。 */
export function resolveDataRoot(bridgeDir, env = process.env) {
  const fromEnv = env && env.CL_DATA;
  if (fromEnv) return canonical(path.resolve(String(fromEnv)));
  try {
    const ptr = path.join(bridgeDir, ".data-root");
    if (fs.existsSync(ptr)) {
      const raw = fs.readFileSync(ptr, "utf8").trim();
      if (raw) return canonical(path.resolve(path.isAbsolute(raw) ? raw : path.join(bridgeDir, raw)));
    }
  } catch { /* 指针不可读 → 回落 */ }
  return canonical(path.join(bridgeDir, "data"));
}

/** 数据根下的路径拼接：dataPath(bridgeDir, "watch", "x.json")。 */
export function dataPath(bridgeDir, ...parts) {
  return path.join(resolveDataRoot(bridgeDir), ...parts);
}
