import { chromium } from 'playwright';
import path from 'node:path';

const profile = path.resolve('profile');
const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  chromiumSandbox: false,
});

await context.newPage();
await context.pages()[0].goto('https://www.linkedin.com/jobs/', { waitUntil: 'domcontentloaded' });
console.log('Sign in in the Chromium window, then close it to save the local profile.');
await new Promise(() => {});
