import * as fs from 'fs';
import * as path from 'path';
import { test, expect } from '../fixtures/electron-fixture';
import { addSong, selectSongFromPalette } from '../helpers/song-helpers';
import type { Page } from '@playwright/test';
import { isFontRegistered, rendersWithMonospaceFont } from '../helpers/font-helpers';

const FONT_FILE = path.join(__dirname, '../../../../../assets/fonts/iosevka/iosevka-fixed-regular.woff2');
const FAMILY = 'Biserica Sans';
const VARIABLE_FONT_FILE = path.join(__dirname, '../../../../../assets/fonts/montserrat/Montserrat-VariableFont_wght.ttf');
const VARIABLE_FAMILY = 'Biserica Variabil';

async function openSettingsTab(page: Page, tab: string) {
  await page.locator('[data-testid="settings-button"]').click();
  await expect(page.locator('[role="dialog"]')).toBeVisible({ timeout: 5000 });
  await page.locator('[role="tab"]').filter({ hasText: tab }).first().click();
}

async function uploadFont(page: Page, name = 'Biserica_Sans.woff2', buffer = fs.readFileSync(FONT_FILE)) {
  await openSettingsTab(page, 'Fonturi');
  await page.locator('#font-file-input').setInputFiles({ name, mimeType: 'font/woff2', buffer });
}

function fontLoaded(page: Page, family: string) {
  return () => page.evaluate((f) => document.fonts.check(`16px "${f}"`, 'A') &&
    Array.from(document.fonts).some((face) => face.family.replace(/"/g, '') === f), family);
}

function readWeights(page: Page, family: string) {
  return page.evaluate((f) => {
    const face = Array.from(document.fonts).find((item) => item.family.replace(/"/g, '') === f);
    const context = document.createElement('canvas').getContext('2d')!;
    const width = (weight: number) => {
      context.font = `${weight} 40px "${f}"`;
      return context.measureText('Aleluia Domnului').width;
    };
    return { weight: face?.weight, regular: width(400), medium: width(500), bold: width(700) };
  }, family);
}

async function chooseFontForActiveStyle(page: Page, family: string) {
  await page.locator('[role="tab"]').filter({ hasText: 'Stiluri text' }).click();
  await page.locator('#style-font').click();
  await page.getByRole('option', { name: family }).click();
  await expect(page.locator('#style-font')).toContainText(family);
  await page.getByRole('button', { name: 'Salvează' }).click();
  await expect(page.getByRole('button', { name: 'Salvează' })).toBeHidden();
}

test.describe('Custom Fonts', () => {
  test('uploaded font is listed and registered in the app', async ({ mainWindow }) => {
    await uploadFont(mainWindow);
    const item = mainWindow.locator('[data-testid="custom-font-item"]').filter({ hasText: FAMILY });
    await expect(item).toBeVisible({ timeout: 10000 });
    await expect(item).toContainText('Biserica_Sans.woff2');
    await expect.poll(fontLoaded(mainWindow, FAMILY), { timeout: 10000 }).toBe(true);
    // The glyphs really come from the uploaded (monospaced) file
    expect(await rendersWithMonospaceFont(mainWindow, FAMILY)).toBe(true);
  });

  test('variable font keeps its whole weight range', async ({ mainWindow }) => {
    await uploadFont(mainWindow, 'Biserica_Variabil.ttf', fs.readFileSync(VARIABLE_FONT_FILE));
    await expect.poll(fontLoaded(mainWindow, VARIABLE_FAMILY), { timeout: 10000 }).toBe(true);
    const weights = await readWeights(mainWindow, VARIABLE_FAMILY);
    expect(weights.weight).toBe('100 900');
    // Every weight renders differently instead of falling back to 400
    expect(weights.medium).toBeGreaterThan(weights.regular);
    expect(weights.bold).toBeGreaterThan(weights.medium);
  });

  test('invalid font file is rejected', async ({ mainWindow }) => {
    await uploadFont(mainWindow, 'broken.ttf', Buffer.from('not a font'));
    await expect(mainWindow.getByText('Unele fonturi nu au fost încărcate')).toBeVisible({ timeout: 5000 });
    await expect(mainWindow.getByText('Fișierul nu este un font valid.', { exact: false })).toBeVisible();
    await expect(mainWindow.locator('[data-testid="custom-font-item"]')).toHaveCount(0);
  });

  test('custom font is used on the audience screen', async ({ mainWindow, audienceWindow }) => {
    await uploadFont(mainWindow);
    await expect(mainWindow.locator('[data-testid="custom-font-item"]')).toHaveCount(1, { timeout: 10000 });
    await chooseFontForActiveStyle(mainWindow, FAMILY);
    await mainWindow.keyboard.press('Escape');

    await addSong(mainWindow, 'Custom Font Song', `Verse\nAmazing grace how sweet the sound\n---\nVerse`);
    await selectSongFromPalette(mainWindow, 'custom font song', 'Custom Font Song');
    const slides = mainWindow.locator('[data-testid="song-slide-item"]').filter({ hasText: /\S+/ });
    await slides.first().click();
    await expect(audienceWindow.locator('body')).toContainText(/amazing grace/i, { timeout: 5000 });

    await expect.poll(fontLoaded(audienceWindow, FAMILY), { timeout: 10000 }).toBe(true);
    const usedFamily = await audienceWindow
      .getByText(/amazing grace/i)
      .first()
      .evaluate((el) => getComputedStyle(el).fontFamily);
    expect(usedFamily).toContain(FAMILY);
    // Registered in the projection window's own document and really rendered there
    expect(await isFontRegistered(audienceWindow, FAMILY)).toBe(true);
    expect(await rendersWithMonospaceFont(audienceWindow, FAMILY)).toBe(true);
  });

  test('deleting a font used by a style reverts the style to Montserrat', async ({ mainWindow }) => {
    await uploadFont(mainWindow);
    await expect(mainWindow.locator('[data-testid="custom-font-item"]')).toHaveCount(1, { timeout: 10000 });
    await chooseFontForActiveStyle(mainWindow, FAMILY);

    await mainWindow.locator('[role="tab"]').filter({ hasText: 'Fonturi' }).click();
    await mainWindow.getByRole('button', { name: `Șterge fontul ${FAMILY}` }).click();
    const confirm = mainWindow.getByRole('dialog').filter({ hasText: 'vor reveni la Montserrat' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Șterge', exact: true }).click();
    await expect(mainWindow.locator('[data-testid="custom-font-item"]')).toHaveCount(0);
    await expect.poll(() => isFontRegistered(mainWindow, FAMILY)).toBe(false);

    await mainWindow.locator('[role="tab"]').filter({ hasText: 'Stiluri text' }).click();
    await expect(mainWindow.locator('#style-font')).toContainText('Montserrat');
  });
});
