import React, { useMemo } from 'react';
import type { StandardEditorProps } from '@grafana/data';
import { RadioButtonGroup, Stack } from '@grafana/ui';
import { decidePower, probePower, type PowerMode } from '@city/app/power';

const MODES: Array<{ value: PowerMode; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'full', label: 'Full' },
  { value: 'low', label: 'Low power' },
];

/** The radio plus the mode this browser ends up in; the probe is cached, so it matches the panel. */
export const PowerEditor = ({ value, onChange }: StandardEditorProps<PowerMode>) => {
  const mode = value ?? 'auto';
  const now = useMemo(() => decidePower(mode, probePower), [mode]);
  return (
    <Stack direction="column" gap={1}>
      <RadioButtonGroup options={MODES} value={mode} onChange={onChange} />
      {mode === 'auto' && (
        <div data-testid="power-effective">
          This browser: {now.power === 'low' ? 'low power' : 'full'} ({now.reason})
        </div>
      )}
    </Stack>
  );
};
