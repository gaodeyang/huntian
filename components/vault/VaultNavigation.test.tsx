import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../../application/i18n/I18nProvider';
import { TooltipProvider } from '../ui/tooltip';
import { VaultNavigation } from './VaultNavigation';
import { VAULT_RAIL, vaultRailLayout } from './vaultRailLayout';

function renderRail(collapsed: boolean) {
  return renderToStaticMarkup(
    <I18nProvider locale="zh-CN">
      <TooltipProvider>
        <VaultNavigation current="fleet" collapsed={collapsed} onSettings={() => {}} onCreateLocalTerminal={() => {}} onSelect={() => {}}>
          <button type="button">Plugin</button>
        </VaultNavigation>
      </TooltipProvider>
    </I18nProvider>,
  );
}

test('vault starts on the labeled 88px rail and keeps manual resize and collapse', () => {
  assert.deepEqual(vaultRailLayout(VAULT_RAIL.normal), { mode: 'rail', width: 88 });
  assert.deepEqual(vaultRailLayout(0), { mode: 'rail', width: 88 });
  assert.deepEqual(vaultRailLayout(42), { mode: 'compact', width: 56 });
  assert.deepEqual(vaultRailLayout(204), { mode: 'wide', width: 204 });
  assert.deepEqual(vaultRailLayout(400), { mode: 'wide', width: 320 });
});

test('all vault destinations keep accessible names and the selected page in both modes', () => {
  for (const compact of [false, true]) {
    const markup = renderRail(compact);
    for (const label of ['主机', '终端', 'Agent', '机队', '监控', '笔记', '钥匙串', '代理', '端口转发', '脚本', '已知主机', '日志', '设置']) {
      assert.ok(markup.includes(`aria-label="${label}"`), label);
      assert.equal(markup.includes(`>${label}</span>`), !compact, label);
    }
    assert.match(markup, /aria-current="page" aria-label="机队"/);
    assert.equal(markup.match(/aria-current="page"/g)?.length, 1);
    assert.match(markup, /data-plugin-vault-fallback/);
    assert.match(markup, />Plugin<\/button>/);
  }
});
