import React from 'react';
import type { StandardEditorProps } from '@grafana/data';
import { DataSourcePicker } from '@grafana/runtime';

/** Data source picker storing the uid; `settings.type` limits it to one plugin type. */
export const DatasourceEditor = ({ value, onChange, item }: StandardEditorProps<string, { type?: string }>) => (
  <DataSourcePicker
    current={value || null}
    pluginId={item.settings?.type}
    noDefault
    onChange={(ds) => onChange(ds.uid)}
    onClear={() => onChange('')}
  />
);
