import { parentPort } from 'node:worker_threads';
// Source checkouts declare type=module. The unpacked Desktop server does
// not have a package.json. Install both tsx loaders just like the parent.
import { register as registerCjs } from 'tsx/cjs/api';
import { register as registerEsm } from 'tsx/esm/api';
registerCjs();
registerEsm();
let redact=()=> '沙盒模块加载失败，请检查本地安装依赖';
try {
  const trace=await import('./requestTrace.ts');
  redact=(trace.default||trace).redactTraceValue;
  const turn=await import('./sandboxTurn.ts');
  const {run}=turn.default||turn;
  parentPort.postMessage({kind:'done', ...await run()});
} catch (error) {
  parentPort.postMessage({kind:'error',error:redact(String(error?.message || '沙盒运行失败'))});
}
