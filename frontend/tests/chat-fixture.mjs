// Run the workbench in a clean browser profile. Callers supply deterministic API fixtures.
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');

export const signedInUser = {user:{id:"studio-user",display_name:"创作者"}, memberships:[{project_id:"fixture",role:"admin"}]};
export const assistantDefaults = {
  personal: { revision: 0, options: {} }, project: { revision: 0, options: {} },
  effective: { profile: "standard", use_memory: true, use_history: true, auto_memory: false,
    allow_sandbox: false, allow_web: false },
};

export async function startChatFixture(folder, { account = false } = {}) {
  const out = resolve(process.env.ARTIFACT_DIR || folder);
  await mkdir(out, { recursive: true });
  const css = (await readdir(resolve('dist/assets'))).find(n => n.startsWith('index-') && n.endsWith('.css'));
  await writeFile(resolve(out, 'production.css'), await readFile(resolve('dist/assets', css)));
  await build({ stdin: { contents: `
  import React from 'react'; import {createRoot} from 'react-dom/client';
  import {QueryClient,QueryClientProvider} from '@tanstack/react-query'; import {BrowserRouter} from 'react-router-dom';
  import {AuthProvider, useAuth} from './src/lib/auth'; import {I18nProvider} from './src/lib/i18n';
  import {ConversationWorkspace} from './src/components/workbench/ConversationWorkspace';
  localStorage.setItem('inspiration_token','offline-fixture');
  ${account ? `
  import {ConfirmProvider} from './src/components/ui/confirm';
  import {ThemeProvider} from './src/lib/theme';
  import {AccountSettings} from './src/components/AccountSettings';
  import {useSearchParams} from 'react-router-dom';
  function ReadyChat() {
    const [params,setParams]=useSearchParams();
    function show(panel) {
      const next=new URLSearchParams(params);
      if(panel)next.set('account',panel);else next.delete('account');
      setParams(next,{replace:true});
    }
    return useAuth().me ? <ThemeProvider><ConfirmProvider><ConversationWorkspace projectId="fixture"/>
      <AccountSettings panel={params.get('account')} onSelect={show} onClose={()=>show(null)}/>
      </ConfirmProvider></ThemeProvider> : null;
  }` : 'function ReadyChat(){ return useAuth().me ? <ConversationWorkspace projectId="fixture"/> : null; }'}
  const q=new QueryClient({defaultOptions:{queries:{retry:false}}});
  createRoot(document.getElementById('root')).render(<I18nProvider><QueryClientProvider client={q}><AuthProvider><BrowserRouter><ReadyChat/></BrowserRouter></AuthProvider></QueryClientProvider></I18nProvider>);
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, loader: { '.svg': 'dataurl', '.png': 'dataurl' }, outfile: resolve(out, 'fixture.js'), format: 'esm', jsx: 'automatic', alias: { '@': resolve('src') }, define: { 'process.env.NODE_ENV': '"development"' } });
  await writeFile(resolve(out, 'index.html'), '<!doctype html><html class="light"><meta charset="utf-8"><link rel="stylesheet" href="/production.css"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0}.conversation-workspace{height:100vh!important;min-height:0!important}#root{height:100vh}</style><div id="root"></div><script type="module" src="/fixture.js"></script></html>');
  const server = createServer(async (req, res) => { const name = ({ '/fixture.js': 'fixture.js', '/fixture.css': 'fixture.css', '/production.css': 'production.css' })[req.url] || 'index.html'; res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html'); res.end(await readFile(resolve(out, name))); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  return {
    out, browser, url: 'http://127.0.0.1:' + server.address().port + '/projects/fixture/workbench?conversation=chat',
    async close() {
      await browser.close();
      await new Promise(r => server.close(r));
    },
  };
}
