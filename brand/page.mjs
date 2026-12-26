import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import puppeteer from "puppeteer-core"

const root = resolve(import.meta.dirname, "..")
const write = process.argv.includes("--write")
const browser = await puppeteer.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" }),
  headless: true,
})
const cwd = await mkdtemp(join(tmpdir(), "enclave-page-"))
const key = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x
const fields = `from=hex&name=Netflix&field=email&field=password&key=${key}`

async function check(theme) {
  execFileSync(process.execPath, [join(root, "scripts/page.ts")], {
    cwd, env: { ...process.env, ENCLAVE_THEME: theme, ENCLAVE_COLOR: "" },
  })
  const file = pathToFileURL(join(cwd, "convex/page.gen.ts"))
  const { html, csp } = await import(`${file}?${theme}`)
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true })
  await page.setRequestInterception(true)
  page.on("request", request => {
    if (request.url().split("#")[0] !== "https://relay.example/request") return request.abort()
    if (request.method() === "POST") return request.respond({ status: 204 })
    return request.respond({
      contentType: "text/html; charset=utf-8",
      headers: { "Content-Security-Policy": csp },
      body: html.replace("%state%", "open"),
    })
  })
  async function open(query) {
    await page.goto("about:blank")
    await page.goto("https://relay.example/request#" + query)
    await page.waitForSelector('html[data-state="ask"]')
    await page.evaluate(() => document.fonts.ready.then(() => {}))
  }

  await open(fields)
  assert.equal(await page.$eval(".decline", node => node.hidden), true)
  await open("v=2&" + fields)
  await page.type("#field-0", "alex@example.com")
  await page.type("#field-1", "example-only")
  await page.evaluate(() => document.activeElement.blur())
  for (const scheme of ["light", "dark"]) {
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }])
    for (const [width, height] of [[320, 568], [390, 664], [390, 844]]) {
      await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: true })
      await page.evaluate(async () => { await Promise.all(document.getAnimations().map(a => a.finished)) })
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const { y, height: h } = await (await page.$(".decline")).boundingBox()
      assert(y + h <= height, `${theme} decline ends at ${y + h} on ${width}×${height}`)
      if (write && width === 390) {
        const path = height === 844
          ? `assets/${theme}-${scheme}.png`
          : `site/public/shots/hero/${theme}-${scheme}.webp`
        await page.screenshot({ path: join(root, path) })
      }
    }
  }

  await open("v=2&to=proton&" + fields)
  assert.match(await page.$eval("#reuse", node => node.textContent), /Proton Pass/)
  const paste = (field, value) => page.$eval(field, (input, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData("text/plain", text)
    return input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }))
  }, value)
  assert.equal(await paste("#field-0", "alex@example.com\r\n"), true)
  assert.equal(await paste("#field-0", "one@example.com\ntwo@example.com"), false)
  await page.type("#field-0", "alex@example.com")
  assert.equal(await page.$eval("#field-0", input => input.checkValidity()), true)
  assert.equal(await paste("#field-1", "first\nsecond"), false)
  assert.equal(await page.$eval("#field-1", input => input.value), "")
  await page.click("#fields button.reveal:not([hidden])")
  assert.equal(await page.$eval("#field-1", input => input.value), "first\nsecond")
  await page.click("#fields button.reveal:not([hidden])")
  await page.click(".clear:not([hidden])")
  await page.type("#field-1", "replacement")
  assert.equal(await page.$eval("#field-1", input => input.value), "replacement")
  await page.click(".decline")
  await page.waitForSelector('html[data-state="declined"]')
  assert.equal(await page.$eval("#field-1", input => input.value), "")
  await page.close()
  console.log(`${theme} passed`)
}

try {
  await mkdir(join(cwd, "convex"))
  await symlink(join(root, "page"), join(cwd, "page"), "dir")
  for (const theme of ["ledger", "field"]) await check(theme)
  if (write) {
    const card = await browser.newPage()
    await card.setViewport({ width: 1200, height: 630 })
    await card.goto(pathToFileURL(join(root, "site/og.html")).href)
    await card.evaluate(() => document.fonts.ready.then(() => {}))
    await card.screenshot({ path: join(root, "site/public/og.png") })
  }
} finally {
  await browser.close()
  await rm(cwd, { recursive: true, force: true })
}
