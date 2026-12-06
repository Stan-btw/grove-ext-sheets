import React from 'react';
import { defineExtension } from '@grove/sdk';
import { SheetsApp } from './sheets/views/SheetsApp';

export default defineExtension({
  id: 'sheets',
  DashboardView: () => <SheetsApp />,
  windows: {
    sheets: () => <SheetsApp />,
  },
});
