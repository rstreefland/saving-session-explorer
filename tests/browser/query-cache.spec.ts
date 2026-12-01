import { cleanup } from '@testing-library/react';
import { get } from 'idb-keyval';
import { expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { QUERY_CACHE_KEY } from '../../src/api/queryCache';
import { connectedAccount, openApp, page } from './fixtures';

test('restores cached results across reloads, refreshes cleanly, and isolates credentials', async () => {
  await page.viewport(1280, 900);
  await connectedAccount();
  await openApp();

  await expect.element(page.getByRole('heading', { name: 'Connected to Octopus' })).toBeVisible();
  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();

  await expect.poll(async () => String((await get(QUERY_CACHE_KEY)) ?? '')).toContain('"sessions"');
  const storedRaw = String(await get(QUERY_CACHE_KEY));
  expect(storedRaw).not.toContain('synthetic-test-key');

  cleanup();
  await commands.resetRoutes();
  const reloadFetchSpy = vi.spyOn(window, 'fetch');

  await openApp();
  await expect.element(page.getByRole('heading', { name: 'Connected to Octopus' })).toBeVisible();
  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();
  expect(reloadFetchSpy).not.toHaveBeenCalled();
  reloadFetchSpy.mockRestore();

  await commands.accountRoutes({ homeMini: false });
  const fetchSpy = vi.spyOn(window, 'fetch');
  const refreshButton = page.getByRole('button', { name: 'Refresh results' });
  await refreshButton.click();
  await expect.poll(() => fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
  await expect.element(refreshButton).toBeEnabled();
  await expect.element(page.getByRole('heading', { name: 'Connected to Octopus' })).toBeVisible();
  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();

  await page.getByRole('button', { name: 'Forget account' }).click();
  await expect.element(page.getByRole('heading', { name: 'No account loaded' })).toBeVisible();
  await expect.poll(async () => await get(QUERY_CACHE_KEY)).toBeUndefined();

  await page.getByLabelText('Octopus API key').fill('synthetic-test-key');
  await page.getByLabelText('Account number').fill('A-TEST');
  await page.getByRole('button', { name: 'Connect & compare' }).click();
  await expect.element(page.getByRole('heading', { name: 'Connected to Octopus' })).toBeVisible();
  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();
  await expect.poll(async () => String((await get(QUERY_CACHE_KEY)) ?? '')).toContain('"sessions"');

  cleanup();
  await commands.resetRoutes();

  await openApp();
  await expect.element(page.getByRole('heading', { name: 'Connected to Octopus' })).toBeVisible();
  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();
});

test('discards persisted cache on reload when credentials change', async () => {
  await page.viewport(1280, 900);
  await connectedAccount();
  await openApp();

  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();
  await expect.poll(async () => String((await get(QUERY_CACHE_KEY)) ?? '')).toContain('"sessions"');
  const firstCached = String(await get(QUERY_CACHE_KEY));

  cleanup();
  localStorage.setItem('session-lens.api-key', 'different-key');
  const fetchSpy = vi.spyOn(window, 'fetch');

  await openApp();
  await expect
    .element(page.getByRole('table', { name: 'Power down session history' }))
    .toBeVisible();
  expect(fetchSpy).toHaveBeenCalled();
  await expect.poll(async () => String(await get(QUERY_CACHE_KEY))).not.toBe(firstCached);
});
