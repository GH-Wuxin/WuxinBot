import { listCodexModels } from './codexAppServer.js';
import { fetchOpenAI } from './openAITransport.js';

export async function listProviderModels(db: any, provider = db.settings.llmProvider, overrideBase = '') {
  try {
    if (provider === 'codex-app-server') {
      const models = await listCodexModels(db.settings);
      return {
        provider,
        models: (models || [])
          .map((model) => ({
            id: String(model.model || model.id || ''),
            label: String(model.displayName || model.model || model.id || ''),
          }))
          .filter((model) => model.id),
      };
    }
    const base = (
      overrideBase ||
      String(db.settings.apiBaseUrl || '') ||
      (provider === 'deepseek' ? 'https://api.deepseek.com' : '')
    ).replace(/\/$/, '');
    if (!base) return { provider, models: [], error: '没有可用的接口地址' };
    const key =
      provider === 'deepseek'
        ? String(db.settings.deepseekApiKey || db.settings.apiKey || '')
        : String(db.settings.apiKey || '');
    const response = await fetchOpenAI(base + '/models', {
      headers: key ? { authorization: 'Bearer ' + key } : {},
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { provider, models: [], error: '上游返回 ' + response.status };
    const data = await response.json();
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    return {
      provider,
      models: list
        .map((item) => ({
          id: String(item.id || item.model || ''),
          label: String(item.displayName || item.id || item.model || ''),
        }))
        .filter((model) => model.id),
    };
  } catch (error) {
    return { provider, models: [], error: (error && error.message) || String(error) };
  }
}
