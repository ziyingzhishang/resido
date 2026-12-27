/** core 子插件：随 preset 作用域注册 ledger_* 工具（彻底解耦对比测试工具）。 */
import { registerTools } from "./tools.js";

export const inject = ["tools"];

export function apply(ctx, config) {
  ctx.effect(() => {
    let d1 = () => {};
    try {
      d1 = registerTools(ctx, config ?? {}) || (() => {});
    } catch (e) {
      ctx.logger?.warn?.("resido/core: registerTools failed: %s", e);
    }
    return () => {
      try { d1(); } catch (_err) { void _err; }
    };
  }, "contextledger/core");
}
