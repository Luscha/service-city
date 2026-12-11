import React from 'react';
import type { StandardEditorProps } from '@grafana/data';
import { Button, ClipboardButton, Stack, TextArea } from '@grafana/ui';
import { locationService } from '@grafana/runtime';
import { loadRegistry, parseRegistry, registryKey } from '../data/registry';
import type { CityInstanceState } from '../types';

/** The order this browser stored for the panel being edited (when no instance state arrives). */
function storedRegistry(): string {
  const loc = locationService.getLocation();
  const uid = /\/d\/([^/]+)/.exec(loc.pathname)?.[1];
  const panel = new URLSearchParams(loc.search).get('editPanel');
  if (!panel) {
    return '';
  }
  const reg = loadRegistry(registryKey(uid, panel));
  return reg.services.length ? JSON.stringify(reg) : '';
}

/**
 * Freeze or unfreeze the first-seen order. The live order comes from the panel through Grafana's
 * panel instance state.
 */
export const RegistryEditor = ({ value, onChange, context }: StandardEditorProps<string>) => {
  const live = (context.instanceState as CityInstanceState | undefined)?.registry ?? storedRegistry();
  const frozen = parseRegistry(value);
  const invalid = !!value?.trim() && !frozen;
  return (
    <Stack direction="column" gap={1}>
      <div>
        {frozen
          ? `Frozen: ${frozen.services.length} services in a fixed order. New services are placed after them.`
          : 'Not frozen: this browser keeps its own first-seen order.'}
      </div>
      <TextArea
        rows={5}
        value={value ?? ''}
        invalid={invalid}
        placeholder='{"v":1,"services":[{"n":"checkout"}, ...]}'
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      <Stack direction="row" gap={1} wrap="wrap">
        <Button size="sm" variant="secondary" icon="lock" disabled={!live} onClick={() => onChange(live)}>
          Freeze current city
        </Button>
        <ClipboardButton size="sm" variant="secondary" icon="copy" getText={() => value || live}>
          Copy JSON
        </ClipboardButton>
        <Button size="sm" variant="secondary" icon="unlock" disabled={!value} onClick={() => onChange('')}>
          Unfreeze
        </Button>
      </Stack>
    </Stack>
  );
};
