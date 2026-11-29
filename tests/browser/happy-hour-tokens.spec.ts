import { expect, test } from 'vitest';
import { page, connectedAccount, openApp } from './fixtures';

test('Happy Hours token badge stays readable and fits on mobile and desktop', async () => {
  localStorage.setItem('session-lens.theme', 'dark');
  await page.viewport(320, 852);
  await connectedAccount();
  await openApp();
  const tab = page.getByRole('tab', { name: 'Happy Hours', exact: true });
  const badge = tab.getBySelector('.happy-hour-tokens');
  await expect.element(badge).toHaveTextContent('3 tokens');
  for (const width of [320, 1280]) {
    await page.viewport(width, 852);
    await document.fonts.ready;
    const badgeBounds = badge.element().getBoundingClientRect();
    const tabBounds = tab.element().getBoundingClientRect();
    expect(badgeBounds.left).toBeGreaterThanOrEqual(tabBounds.left);
    expect(badgeBounds.right).toBeLessThanOrEqual(tabBounds.right);
    expect(badgeBounds.top).toBeGreaterThanOrEqual(tabBounds.top);
    expect(badgeBounds.bottom).toBeLessThanOrEqual(tabBounds.bottom);
    expect(document.documentElement.scrollWidth <= innerWidth).toBe(true);
    await tab.click();
    await expect.element(tab).toHaveAttribute('aria-selected', 'true');
    expect(getComputedStyle(badge.element()).color).toBe(
      getComputedStyle(document.documentElement).color,
    );
  }
});

test('Weekend Happy Hours booking fits mobile and desktop and supports one-click book and cancel', async () => {
  await page.viewport(320, 900);
  await connectedAccount();
  await openApp();

  const tab = page.getByRole('tab', { name: 'Happy Hours', exact: true });
  await expect.element(tab).toHaveTextContent('3 tokens');
  await tab.click();

  const booking = page.getByRole('region', { name: 'Weekend Happy Hours booking' });
  await expect.element(booking).toBeVisible();
  await document.fonts.ready;

  const daySwitcher = booking.getByRole('group', { name: 'Select booking date' });
  await expect.element(daySwitcher).toBeVisible();
  expect(document.documentElement.scrollWidth <= innerWidth).toBe(true);
  expect(
    getComputedStyle(booking.getBySelector('.happy-hour-slot-time').first().element()).fontSize,
  ).toBe('14px');
  expect(
    getComputedStyle(booking.getBySelector('.happy-hour-badge').first().element()).fontSize,
  ).toBe('12px');
  await expect
    .element(booking.getByRole('button', { name: 'Full (7 Nov 2026, 3:00pm – 4:00pm)' }))
    .toBeDisabled();

  const bookBtn = booking.getByRole('button', { name: 'Book 7 Nov 2026, 2:00pm – 3:00pm' });
  expect(bookBtn.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await bookBtn.click();

  await expect.element(tab).toHaveTextContent('1 token');
  await expect
    .element(booking.getByRole('status'))
    .toHaveTextContent('Booked 7 Nov 2026, 2:00pm – 3:00pm.');

  await page.viewport(1280, 900);
  await document.fonts.ready;
  expect(document.documentElement.scrollWidth <= innerWidth).toBe(true);
  await expect.element(booking.getByRole('list', { name: 'Slots for 7 Nov 2026' })).toBeVisible();
  await expect.element(booking.getByRole('list', { name: 'Slots for 8 Nov 2026' })).toBeVisible();

  const cancelBtn = booking.getByRole('button', { name: 'Cancel 7 Nov 2026, 1:00pm – 2:00pm' });
  await cancelBtn.click();

  await expect.element(tab).toHaveTextContent('3 tokens');
  await expect
    .element(booking.getByRole('status'))
    .toHaveTextContent('Cancelled 7 Nov 2026, 1:00pm – 2:00pm.');
});
