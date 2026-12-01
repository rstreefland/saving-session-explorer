import { afterEach, beforeEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { commands } from 'vitest/browser';
import { clearPersistedQueryCache } from '../../src/api/queryCache';
import '@fontsource/dm-sans/latin-400.css';
import '@fontsource/dm-sans/latin-500.css';
import '@fontsource/dm-sans/latin-600.css';
import '@fontsource/dm-sans/latin-700.css';
import '../../src/styles/theme.css';
import '../../src/style.css';
import '../../src/styles/sessionHistory.css';
import '../../src/styles/connection.css';

beforeEach(async () => {
  localStorage.clear();
  await clearPersistedQueryCache();
  await commands.resetRoutes();
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await clearPersistedQueryCache();
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
});
