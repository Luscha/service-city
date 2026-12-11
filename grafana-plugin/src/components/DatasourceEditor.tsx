import React from 'react';
import type { StandardEditorProps } from '@grafana/data';
import { DataSourcePicker, getDataSourceSrv } from '@grafana/runtime';
import { Input, Stack } from '@grafana/ui';

/** A name, uid or `${variable}`: Grafana does not interpolate panel options, the panel does. */
const known = (value: string) => {
  try {
    return !!value && !!getDataSourceSrv().getInstanceSettings(value);
  } catch {
    return false;
  }
};

/**
 * Free text so a name or a `${variable}` can be typed, with a picker for the plain case.
 * `settings.type` limits the picker to one plugin type.
 */
export const DatasourceEditor = ({ value, onChange, item }: StandardEditorProps<string, { type?: string }>) => (
  <Stack direction="column" gap={1}>
    <Input
      value={value ?? ''}
      placeholder={item.settings?.type === 'tempo' ? 'Tempo - ${env}' : 'Prometheus - ${env}'}
      onChange={(e) => onChange(e.currentTarget.value)}
    />
    <DataSourcePicker
      current={known(value) ? value : null}
      pluginId={item.settings?.type}
      placeholder="Or pick a data source"
      noDefault
      onChange={(ds) => onChange(ds.uid)}
      onClear={() => onChange('')}
    />
  </Stack>
);
