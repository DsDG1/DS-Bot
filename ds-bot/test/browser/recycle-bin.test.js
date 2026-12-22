import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { RecycleBinSection } from './src/client/kept-private.js'
      import { CONTROLS_CSS, SettingRow, SettingSection } from './src/client/ui/controls.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'

      window.__calls = []
      function Fixture() {
        const [entries, setEntries] = useState([{
          id: 'bot-1',
          name: '回收站研究助手 ExtraordinarilyLongRecycledBotNameWithoutSpaces',
          purgeAt: Date.now() + 30 * 86400000,
        }])
        const act = (operation, id) => {
          window.__calls.push([operation, id])
          return new Promise(resolve => {
            window.__finishOperation = () => {
              setEntries(current => current.filter(entry => entry.id !== id))
              resolve(true)
            }
          })
        }
        const actions = {
          restoreRecycledBot: id => act('restore', id),
          purgeRecycledBot: id => act('purge', id),
        }
        const roster = {
          recycleBin: entries,
          purgeDays: 30,
          readOnly: document.getElementById('root').hasAttribute('data-read-only'),
        }
        return h(RecycleBinSection, {
          roster, actions, run: promise => promise,
          Section: SettingSection, Row: SettingRow,
        })
      }

      const style = document.createElement('style')
      style.textContent = botOwnCss(SHELL_CSS) + CONTROLS_CSS
        + 'html,body{margin:0}#root{width:100%}*{animation:none!important;transition:none!important}'
      document.head.append(style)
      createRoot(document.getElementById('root')).render(h(Fixture))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

test('Recycle Bin stays usable in a real browser', async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  })
  t.after(() => browser.close())
  const openPage = async ({ readOnly = false, colorScheme = 'light', deviceScaleFactor = 1 } = {}) => {
    const page = await browser.newPage({
      viewport: { width: 440, height: 700 }, reducedMotion: 'reduce', colorScheme, deviceScaleFactor,
    })
    page.setDefaultTimeout(3000)
    await page.setContent(`<div id="root"${readOnly ? ' data-read-only' : ''}></div>`)
    await page.addScriptTag({ content: outputFiles[0].text })
    await page.getByRole('heading', { name: 'Recycle Bin · 1' }).waitFor()
    return page
  }

  await t.test('long CJK and unbroken names fit both color schemes and 200% zoom', async () => {
    // At 200% browser zoom, DPR is 2 and the physical window is twice its CSS viewport width.
    for (const colorScheme of ['light', 'dark']) {
      for (const deviceScaleFactor of [1, 2]) {
        const page = await openPage({ colorScheme, deviceScaleFactor })
        try {
          assert.equal(await page.evaluate(() => devicePixelRatio), deviceScaleFactor)
          assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), colorScheme === 'dark')
          for (const width of [320, 440, 768, 1024]) {
            await page.setViewportSize({ width, height: 700 })
            const label = `${width}px at ${deviceScaleFactor * 100}% ${colorScheme}`
            const metrics = await page.locator('.bt-set-card').evaluate(card => ({
              documentOverflow: document.documentElement.scrollWidth - innerWidth,
              rows: [...card.querySelectorAll('.bt-set-row')].map(row => ({
                client: row.clientWidth,
                scroll: row.scrollWidth,
              })),
            }))
            assert.ok(metrics.documentOverflow <= 1, `${label} document overflow: ${metrics.documentOverflow}`)
            for (const row of metrics.rows) {
              assert.ok(row.scroll <= row.client + 1, `${label} row overflow: ${JSON.stringify(row)}`)
            }
            const card = await page.locator('.bt-set-card').boundingBox()
            for (const button of await page.locator('.bt-set-actions button').all()) {
              const box = await button.boundingBox()
              assert.ok(box.x >= card.x - 1 && box.x + box.width <= card.x + card.width + 1,
                `${label} action escaped its card: ${JSON.stringify({ card, box })}`)
            }
          }
        } finally { await page.close() }
      }
    }
  })

  await t.test('a double click only arms deletion and the confirmation expires', async () => {
    const page = await openPage()
    try {
      const purge = page.locator('.bt-set-actions button').nth(1)
      await purge.dblclick()
      assert.equal(await purge.innerText(), 'Delete forever?')
      assert.deepEqual(await page.evaluate(() => window.__calls), [])
      await page.waitForTimeout(4100)
      assert.equal(await purge.innerText(), 'Delete forever')
      assert.deepEqual(await page.evaluate(() => window.__calls), [])
    } finally { await page.close() }
  })

  await t.test('restore and purge expose only their own pending operation', async () => {
    for (const operation of ['restore', 'purge']) {
      const page = await openPage()
      try {
        const buttons = page.locator('.bt-set-actions button')
        const target = buttons.nth(operation === 'restore' ? 0 : 1)
        const other = buttons.nth(operation === 'restore' ? 1 : 0)
        if (operation === 'purge') {
          await target.click()
          assert.equal(await target.innerText(), 'Delete forever?')
        }
        const armedWidth = (await target.boundingBox()).width
        await target.click()
        await page.waitForFunction(() => window.__calls.length === 1)
        assert.equal(await target.innerText(), 'Working…')
        assert.equal(await target.getAttribute('aria-busy'), 'true')
        assert.equal(await other.getAttribute('aria-busy'), null)
        assert.equal(await other.isDisabled(), true)
        const busyWidth = (await target.boundingBox()).width
        assert.ok(busyWidth + 1 >= armedWidth, `${operation} busy label shrank the button: ${armedWidth} -> ${busyWidth}`)
        assert.equal(await target.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, `${operation} busy label was clipped`)
        assert.deepEqual(await page.evaluate(() => window.__calls), [[operation, 'bot-1']])
        await page.evaluate(() => window.__finishOperation())
        await page.getByRole('heading', { name: 'Recycle Bin', exact: true }).waitFor()
        await page.getByText('No recycled Bots.').waitFor()
      } finally { await page.close() }
    }
  })

  await t.test('read-only rows disable both actions', async () => {
    const page = await openPage({ readOnly: true })
    try {
      const buttons = page.locator('.bt-set-actions button')
      assert.equal(await buttons.nth(0).isDisabled(), true)
      assert.equal(await buttons.nth(1).isDisabled(), true)
    } finally { await page.close() }
  })
})
