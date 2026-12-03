import net from 'node:net'
import zlib from 'node:zlib'
import { BridgeError } from '../core/errors.js'
import { abortError, throwIfAborted, BUDGET } from '../core/timeout.js'
import { decodeGbk } from '../core/gbk.js'
import { marketOf } from '../core/codes.js'
import { round } from '../core/util.js'

export const CMD = {
  INIT: Buffer.from('0c0218940001030003000d0001', 'hex'),
  AUTH: Buffer.from('0c031899000120002000db0f7464786c6576656c000000295cf740110000000000000000000000000005', 'hex'),
  LEGACY_SETUP_1: Buffer.from('0c0218930001030003000d0001', 'hex'),
  LEGACY_SETUP_2: Buffer.from('0c0218940001030003000d0002', 'hex'),
  LEGACY_SETUP_3: Buffer.from('0c031899000120002000db0fd5d0c9ccd6a4a8af0000008fc22540130000d500c9ccbdc6f0d7ea0000000002', 'hex'),
}

export const VERSION_FLAG = 0x01007b18
export const KLINE = {
  MIN5: 0, MIN15: 1, MIN30: 2, MIN60: 3, DAY: 9, DAY2: 4, WEEK: 5, MONTH: 6, MIN1: 8,
}

const PRICE_SCALE = 1000
const QUOTE_PRICE_SCALE = 100

function u16 (v) {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(v & 0xffff)
  return b
}
function u32 (v) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(v >>> 0)
  return b
}
function s16 (v) {
  const b = Buffer.alloc(2)
  b.writeInt16LE(v)
  return b
}
function fixedAscii (text, length) {
  const out = Buffer.alloc(length)
  Buffer.from(String(text), 'ascii').copy(out, 0, 0, length)
  return out
}

function concat (...parts) {
  return Buffer.concat(parts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p)))
}

/** Decode TDX's signed, self-describing variable integer. */
export function decodePrice (buffer, position) {
  let pos = position
  let shift = 6
  let value = buffer[pos] & 0x3f
  const negative = Boolean(buffer[pos] & 0x40)
  if (buffer[pos] & 0x80) {
    while (true) {
      pos += 1
      if (pos >= buffer.length) throw new BridgeError('TDX_DECODE_FAILED', '行情数据中的价格变长整数被截断。')
      const b = buffer[pos]
      value += (b & 0x7f) << shift
      shift += 7
      if (!(b & 0x80)) break
    }
  }
  pos += 1
  return [negative ? -value : value, pos]
}

/** Decode TDX's custom 32-bit float used for volume-like fields. */
export function decodeVolume (ivol) {
  const logpoint = ivol >>> 24
  const hleax = (ivol >>> 16) & 0xff
  const lheax = (ivol >>> 8) & 0xff
  const lleax = ivol & 0xff
  const dwEcx = logpoint * 2 - 0x7f
  const dwEdx = logpoint * 2 - 0x86
  const dwEsi = logpoint * 2 - 0x8e
  const dwEax = logpoint * 2 - 0x96
  const tmpEax = Math.abs(dwEcx)
  let xmm6 = 2 ** tmpEax
  if (dwEcx < 0) xmm6 = 1 / xmm6
  let xmm4
  if (hleax > 0x80) {
    const xmm3 = 2 ** (dwEdx + 1)
    xmm4 = 2 ** dwEdx * 128 + (hleax & 0x7f) * xmm3
  } else {
    xmm4 = dwEdx >= 0 ? 2 ** dwEdx * hleax : (1 / 2 ** Math.abs(dwEdx)) * hleax
  }
  let xmm3 = 2 ** dwEsi * lheax
  let xmm1 = 2 ** dwEax * lleax
  if (hleax & 0x80) { xmm3 *= 2; xmm1 *= 2 }
  return xmm6 + xmm4 + xmm3 + xmm1
}

export function formatQuoteTime (raw) {
  if (!Number.isFinite(raw) || raw < 0) return null
  const hours = Math.floor(raw / 1_000_000)
  const frac = raw % 1_000_000
  const totalMs = Math.floor((frac * 3600) / 1000)
  const minutes = Math.floor(totalMs / 60_000)
  const seconds = Math.floor((totalMs % 60_000) / 1000)
  const millis = totalMs % 1000
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

export function buildQuotesRequest (items) {
  const n = items.length
  if (!n) throw new BridgeError('INVALID_ARGS', '报价请求至少需要一只证券。')
  if (n > 80) throw new BridgeError('INVALID_ARGS', '单次报价请求最多 80 只证券。')
  const payloadLen = n * 7 + 12
  const header = concat(
    u16(0x010c), u32(0x02006320), u16(payloadLen), u16(payloadLen), u32(0x0005053e), u32(0), u16(0), u16(n),
  )
  const body = items.map(({ market, code }) => concat(Buffer.from([market]), fixedAscii(code, 6)))
  return concat(header, ...body)
}

export function buildBarsRequest ({ market, code, category, start = 0, count = 800 }) {
  const values = [0x010c, VERSION_FLAG, 0x1c, 0x1c, 0x052d, market, null, category, 1, start, count, 0, 0, 0]
  const fixed = concat(
    u16(values[0]), u32(values[1]), u16(values[2]), u16(values[3]), u16(values[4]), u16(values[5]),
    fixedAscii(code, 6), u16(values[7]), u16(values[8]), u16(values[9]), u16(values[10]), u32(0), u32(0), u16(0),
  )
  return fixed
}

export function buildFinanceRequest ({ market, code }) {
  return concat(Buffer.from('0c1f187600010b000b0010000100', 'hex'), Buffer.from([market]), fixedAscii(code, 6))
}

export function buildSecurityCountRequest (market) {
  return concat(Buffer.from('0c0c186c0001080008004e04', 'hex'), u16(market), Buffer.from('75c73301', 'hex'))
}

export function buildSecurityListRequest (market, start) {
  return concat(Buffer.from('0c0118640101060006005004', 'hex'), u16(market), u16(start), u16(0))
}

export function buildCompanyCategoryRequest ({ market, code }) {
  return concat(Buffer.from('0c0f109b00010e000e00cf02', 'hex'), u16(market), fixedAscii(code, 6), u32(0))
}

export function buildCompanyContentRequest ({ market, code, filename, offset = 0, length = 6000 }) {
  const name = Buffer.alloc(80)
  Buffer.from(String(filename), 'ascii').copy(name)
  return concat(
    Buffer.from('0c07109c000168006800d002', 'hex'),
    u16(market), fixedAscii(code, 6), u16(0), name, u32(offset), u32(length), u32(0),
  )
}

export function buildMinuteRequest ({ market, code }) {
  return concat(Buffer.from('0c1b080001010e000e001d05', 'hex'), u16(market), fixedAscii(code, 6), u32(0))
}

export function buildReportFileRequest ({ filename, start = 0, length = 30000 }) {
  const name = Buffer.alloc(100)
  Buffer.from(String(filename), 'ascii').copy(name)
  return concat(Buffer.from('0c37186a00016e006e00b906', 'hex'), u32(start), u32(length), name)
}

export function buildXdxrFrame ({ market, code, msgId = 0 }) {
  const data = concat(Buffer.from([0x01, 0x00, market]), fixedAscii(code, 6))
  const header = Buffer.alloc(12)
  header[0] = 0x0c
  header.writeUInt32LE(msgId >>> 0, 1)
  header[5] = 0x01
  header.writeUInt16LE(data.length + 2, 6)
  header.writeUInt16LE(data.length + 2, 8)
  header.writeUInt16LE(0x000f, 10)
  return concat(header, data)
}

export function parseQuotes (body, expected = []) {
  if (body.length < 4) throw new BridgeError('TDX_DECODE_FAILED', '报价响应过短。')
  let pos = 2
  const count = body.readUInt16LE(pos); pos += 2
  if (count > 80) throw new BridgeError('TDX_DECODE_FAILED', `报价响应数量异常：${count}`)
  const quotes = []
  for (let i = 0; i < count; i++) {
    const start = pos
    if (pos + 9 > body.length) throw new BridgeError('TDX_DECODE_FAILED', '报价响应记录头截断。')
    const market = body[pos]
    const code = body.subarray(pos + 1, pos + 7).toString('ascii').replace(/\0/g, '')
    const active1 = body.readUInt16LE(pos + 7)
    pos += 9
    let priceRaw, lastDiff, openDiff, highDiff, lowDiff, timeRaw, negPrice, vol, curVol
    ;[priceRaw, pos] = decodePrice(body, pos)
    ;[lastDiff, pos] = decodePrice(body, pos)
    ;[openDiff, pos] = decodePrice(body, pos)
    ;[highDiff, pos] = decodePrice(body, pos)
    ;[lowDiff, pos] = decodePrice(body, pos)
    ;[timeRaw, pos] = decodePrice(body, pos)
    ;[negPrice, pos] = decodePrice(body, pos)
    ;[vol, pos] = decodePrice(body, pos)
    ;[curVol, pos] = decodePrice(body, pos)
    if (pos + 4 > body.length) throw new BridgeError('TDX_DECODE_FAILED', '报价成交额字段截断。')
    const amount = body.readFloatLE(pos); pos += 4
    let sVol, bVol, unknown2, unknown3
    ;[sVol, pos] = decodePrice(body, pos)
    ;[bVol, pos] = decodePrice(body, pos)
    ;[unknown2, pos] = decodePrice(body, pos)
    ;[unknown3, pos] = decodePrice(body, pos)
    const bids = []
    const asks = []
    const bidVols = []
    const askVols = []
    for (let level = 0; level < 5; level++) {
      let bid, ask, bv, av
      ;[bid, pos] = decodePrice(body, pos)
      ;[ask, pos] = decodePrice(body, pos)
      ;[bv, pos] = decodePrice(body, pos)
      ;[av, pos] = decodePrice(body, pos)
      bids.push(round((priceRaw + bid) / QUOTE_PRICE_SCALE, 3))
      asks.push(round((priceRaw + ask) / QUOTE_PRICE_SCALE, 3))
      bidVols.push(bv)
      askVols.push(av)
    }
    if (pos + 6 > body.length) throw new BridgeError('TDX_DECODE_FAILED', '报价记录尾部截断。')
    const tailFlag = body.readUInt16LE(pos); pos += 2
    let u4, u5, u6, u7
    ;[u4, pos] = decodePrice(body, pos)
    ;[u5, pos] = decodePrice(body, pos)
    ;[u6, pos] = decodePrice(body, pos)
    ;[u7, pos] = decodePrice(body, pos)
    const riseSpeed = body.readInt16LE(pos); pos += 2
    const active2 = body.readUInt16LE(pos); pos += 2
    const price = priceRaw / QUOTE_PRICE_SCALE
    const lastClose = (priceRaw + lastDiff) / QUOTE_PRICE_SCALE
    const open = (priceRaw + openDiff) / QUOTE_PRICE_SCALE
    const high = (priceRaw + highDiff) / QUOTE_PRICE_SCALE
    const low = (priceRaw + lowDiff) / QUOTE_PRICE_SCALE
    const change = price - lastClose
    quotes.push({
      market, code, active1,
      price: round(price, 3),
      lastClose: round(lastClose, 3),
      open: round(open, 3),
      high: round(high, 3),
      low: round(low, 3),
      change: round(change, 3),
      pct: lastClose ? round((change / lastClose) * 100, 3) : null,
      vol: Math.max(0, vol),
      curVol: Math.max(0, curVol),
      amount: Number.isFinite(amount) ? round(amount, 2) : null,
      sVol, bVol,
      bid: bids, ask: asks, bidVol: bidVols, askVol: askVols,
      time: formatQuoteTime(timeRaw),
      riseSpeed: Number.isFinite(riseSpeed) ? round(riseSpeed / 100, 3) : null,
      active2,
      rawLength: pos - start,
      tail: { tailFlag, negPrice, unknown2, unknown3, u4, u5, u6, u7 },
    })
    if (pos > body.length) throw new BridgeError('TDX_DECODE_FAILED', '报价响应游标越界。')
  }
  let orderMismatch = false
  let expectedKeys = []
  let returnedKeys = []
  if (expected.length) {
    expectedKeys = expected.map(q => `${q.market}:${q.code}`)
    returnedKeys = quotes.map(q => `${q.market}:${q.code}`)
    orderMismatch = returnedKeys.join(',') !== expectedKeys.join(',')
  }
  return { quotes, consumed: pos, bodyLength: body.length, incomplete: pos !== body.length, orderMismatch, expectedKeys, returnedKeys }
}

function parseKlineDate (body, pos, category) {
  if (category < 4 || category === 7 || category === 8) {
    const zipday = body.readUInt16LE(pos)
    const tminutes = body.readUInt16LE(pos + 2)
    const year = (zipday >> 11) + 2004
    const month = Math.floor((zipday % 2048) / 100)
    const day = (zipday % 2048) % 100
    const hour = Math.floor(tminutes / 60)
    const minute = tminutes % 60
    return [{ date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`, year, month, day, hour, minute }, pos + 4]
  }
  const d = body.readUInt32LE(pos)
  const year = Math.floor(d / 10000)
  const month = Math.floor((d % 10000) / 100)
  const day = d % 100
  return [{ date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, time: '15:00', year, month, day, hour: 15, minute: 0 }, pos + 4]
}

export function parseBars (body, { category, isIndex = false } = {}) {
  if (body.length < 2) throw new BridgeError('TDX_DECODE_FAILED', 'K 线响应过短。')
  let pos = 0
  const count = body.readUInt16LE(pos); pos += 2
  const bars = []
  let pre = 0
  for (let i = 0; i < count; i++) {
    const start = pos
    const [dt, next] = parseKlineDate(body, pos, category)
    pos = next
    let openDiff, closeDiff, highDiff, lowDiff
    ;[openDiff, pos] = decodePrice(body, pos)
    ;[closeDiff, pos] = decodePrice(body, pos)
    ;[highDiff, pos] = decodePrice(body, pos)
    ;[lowDiff, pos] = decodePrice(body, pos)
    if (pos + 8 > body.length) throw new BridgeError('TDX_DECODE_FAILED', 'K 线成交量字段截断。')
    const volumeRaw = body.readFloatLE(pos); pos += 4
    const amountRaw = body.readFloatLE(pos); pos += 4
    let upCount = null
    let downCount = null
    if (isIndex) {
      if (pos + 4 > body.length) throw new BridgeError('TDX_DECODE_FAILED', '指数 K 线涨跌家数字段截断。')
      upCount = body.readUInt16LE(pos); downCount = body.readUInt16LE(pos + 2); pos += 4
    }
    const open = (pre + openDiff) / PRICE_SCALE
    const close = (pre + openDiff + closeDiff) / PRICE_SCALE
    const high = (pre + openDiff + highDiff) / PRICE_SCALE
    const low = (pre + openDiff + lowDiff) / PRICE_SCALE
    pre = pre + openDiff + closeDiff
    const values = [open, close, high, low]
    if (!values.every(Number.isFinite) || values.some(v => v < 0)) {
      throw new BridgeError('TDX_DECODE_FAILED', `K 线价格非法：${dt.date}`)
    }
    bars.push({
      ...dt,
      open: round(open, 3), close: round(close, 3), high: round(high, 3), low: round(low, 3),
      vol: Number.isFinite(volumeRaw) ? round(volumeRaw, 4) : 0,
      amount: Number.isFinite(amountRaw) ? round(amountRaw, 2) : 0,
      ...(isIndex ? { upCount, downCount } : {}),
      rawLength: pos - start,
    })
  }
  return { bars, consumed: pos, bodyLength: body.length, incomplete: pos !== body.length }
}

export function parseFinance (body) {
  // 9B record header + float32 circulating shares + 2 province/industry
  // uint16 + 2 uint32 dates + 30 float32 financial fields = 145B.
  if (body.length < 145) throw new BridgeError('TDX_DECODE_FAILED', '财务响应过短。', { details: { length: body.length } })
  let pos = 2
  const market = body[pos]
  const code = body.subarray(pos + 1, pos + 7).toString('ascii').replace(/\0/g, '')
  pos += 7
  const fmt = (buffer, offset) => {
    if (offset + 4 > buffer.length) throw new BridgeError('TDX_DECODE_FAILED', '财务响应字段截断。')
    return buffer.readFloatLE(offset)
  }
  const liutong = fmt(body, pos); pos += 4
  const province = body.readUInt16LE(pos); pos += 2
  const industry = body.readUInt16LE(pos); pos += 2
  const updatedDate = body.readUInt32LE(pos); pos += 4
  const ipoDate = body.readUInt32LE(pos); pos += 4
  const values = []
  for (let i = 0; i < 30; i++) { values.push(fmt(body, pos)); pos += 4 }
  const [
    zongguben, guojiagu, faqirenfarengu, farengu, bgu, hgu, zhigonggu,
    zongzichan, liudongzichan, gudingzichan, wuxingzichan, gudongrenshu,
    liudongfuzhai, changqifuzhai, zibengongjijin, jingzichan,
    zhuyingshouru, zhuyinglirun, yingshouzhangkuan, yingyelirun, touzishouyu,
    jingyingxianjinliu, zongxianjinliu, cunhuo, lirunzonghe, shuihoulirun,
    jinglirun, weifenpeilirun, meigujingzichan, baoliu2,
  ] = values
  const shares = v => Number.isFinite(v) ? round(v * 10000, 2) : null
  const money = v => Number.isFinite(v) ? round(v * 1000, 2) : null
  return {
    market, code,
    liutongguben: shares(liutong),
    zongguben: shares(zongguben),
    guojiagu: shares(guojiagu), faqirenfarengu: shares(faqirenfarengu), farengu: shares(farengu),
    bgu: shares(bgu), hgu: shares(hgu), zhigonggu: shares(zhigonggu),
    province, industry, updatedDate, ipoDate,
    zongzichan: money(zongzichan), liudongzichan: money(liudongzichan),
    gudingzichan: money(gudingzichan), wuxingzichan: money(wuxingzichan),
    gudongrenshu: Number.isFinite(gudongrenshu) ? round(gudongrenshu, 0) : null,
    liudongfuzhai: money(liudongfuzhai), changqifuzhai: money(changqifuzhai),
    zibengongjijin: money(zibengongjijin), jingzichan: money(jingzichan),
    zhuyingshouru: money(zhuyingshouru), zhuyinglirun: money(zhuyinglirun),
    yingshouzhangkuan: money(yingshouzhangkuan), yingyelirun: money(yingyelirun),
    touzishouyu: money(touzishouyu), jingyingxianjinliu: money(jingyingxianjinliu),
    zongxianjinliu: money(zongxianjinliu), cunhuo: money(cunhuo),
    lirunzonghe: money(lirunzonghe), shuihoulirun: money(shuihoulirun),
    jinglirun: money(jinglirun), weifenpeilirun: money(weifenpeilirun),
    meigujingzichan: Number.isFinite(meigujingzichan) ? round(meigujingzichan, 4) : null,
    reserve2: Number.isFinite(baoliu2) ? round(baoliu2, 4) : null,
    rawLength: pos,
  }
}

export function parseSecurityCount (body) {
  if (body.length < 2) throw new BridgeError('TDX_DECODE_FAILED', '证券数量响应过短。')
  return body.readUInt16LE(0)
}

export function parseSecurityList (body) {
  if (body.length < 2) throw new BridgeError('TDX_DECODE_FAILED', '证券列表响应过短。')
  const count = body.readUInt16LE(0)
  let pos = 2
  const out = []
  for (let i = 0; i < count; i++) {
    if (pos + 29 > body.length) throw new BridgeError('TDX_DECODE_FAILED', '证券列表记录截断。')
    const code = body.subarray(pos, pos + 6).toString('ascii').replace(/\0/g, '')
    const volunit = body.readUInt16LE(pos + 6)
    const name = decodeGbk(body.subarray(pos + 8, pos + 16)).replace(/\0/g, '').trim()
    const decimal = body[pos + 20]
    const preClose = decodeVolume(body.readUInt32LE(pos + 21))
    out.push({ code, volunit, name, decimal, preClose: round(preClose, 3) })
    pos += 29
  }
  return out
}

export function parseCompanyCategories (body) {
  if (body.length < 2) return []
  const count = body.readUInt16LE(0)
  let pos = 2
  const out = []
  for (let i = 0; i < count; i++) {
    if (pos + 152 > body.length) break
    const nameRaw = body.subarray(pos, pos + 64)
    const fileRaw = body.subarray(pos + 64, pos + 144)
    const start = body.readUInt32LE(pos + 144)
    const length = body.readUInt32LE(pos + 148)
    const cut = b => { const i = b.indexOf(0); return decodeGbk(i >= 0 ? b.subarray(0, i) : b) }
    out.push({ name: cut(nameRaw), filename: cut(fileRaw), start, length })
    pos += 152
  }
  return out
}

export function parseCompanyContent (body) {
  if (body.length < 12) return ''
  const length = body.readUInt16LE(10)
  return decodeGbk(body.subarray(12, Math.min(body.length, 12 + length)))
}

export function parseXdxr (body) {
  if (body.length < 11) return []
  let count = body.readUInt16LE(9)
  let pos = 11
  if (count === 0 && body.length >= 11) {
    // Some deployments return count at 9; zero is a valid empty series.
    return []
  }
  const out = []
  const names = {
    1: '除权除息', 2: '送配股上市', 3: '非流通股上市', 4: '未知股本变动', 5: '股本变化',
    6: '增发新股', 7: '股份回购', 8: '增发新股上市', 9: '转配股上市', 10: '可转债上市',
    11: '扩缩股', 12: '非流通股缩股', 13: '送认购权证', 14: '送认沽权证',
  }
  for (let i = 0; i < count; i++) {
    if (pos + 29 > body.length) break
    const market = body[pos]
    const code = body.subarray(pos + 1, pos + 7).toString('ascii').replace(/\0/g, '')
    const date = body.readUInt32LE(pos + 8)
    const category = body[pos + 12]
    const f1 = body.readFloatLE(pos + 13)
    const f2 = body.readFloatLE(pos + 17)
    const f3 = body.readFloatLE(pos + 21)
    const f4 = body.readFloatLE(pos + 25)
    const rec = { market, code, date, category, categoryName: names[category] ?? `类别${category}` }
    if (category === 1) {
      rec.fenhong = round(f1, 6)
      rec.peigujia = round(f2, 6)
      rec.songzhuangu = round(f3, 6)
      rec.peigu = round(f4, 6)
    } else if (category === 11 || category === 12) {
      rec.suogu = round(f3, 6)
    } else if (category === 13 || category === 14) {
      rec.xingquanjia = round(f1, 6)
      rec.fenshu = round(f3, 6)
    } else {
      rec.shares = [round(f1, 6), round(f2, 6), round(f3, 6), round(f4, 6)]
    }
    out.push(rec)
    pos += 29
  }
  return out
}

export function parseMinute (body, { historical = false } = {}) {
  if (body.length < 4) return []
  let count = body.readUInt16LE(0)
  let pos = historical ? 6 : 4
  const out = []
  let price = 0
  for (let i = 0; i < count; i++) {
    let diff, avg, vol
    ;[diff, pos] = decodePrice(body, pos)
    ;[avg, pos] = decodePrice(body, pos)
    ;[vol, pos] = decodePrice(body, pos)
    price += diff
    out.push({ minute: i, price: round(price / 100, 3), avg: round(avg / 100, 3), vol })
  }
  return out
}

export class TdxConnection {
  constructor ({ host, port = 7709, timeoutMs = 8000, label = '' } = {}) {
    this.host = host
    this.port = port
    this.timeoutMs = timeoutMs
    this.label = label
    this.socket = null
    this.buffer = Buffer.alloc(0)
    this.pending = []
    this.connected = false
    this.handshakeMode = null
    this.lastUsed = 0
  }

  async connect (options = {}) {
    const { signal } = options
    if (this.connected) return this
    // One deadline for the whole handshake, not one per step: connect(6s) +
    // INIT(5s) + AUTH(5s) used to be able to outlive the caller's 10s connect
    // budget, leaving a half-built connection occupying a pool slot.
    const deadline = Date.now() + Math.max(1_000, this.timeoutMs)
    const remaining = () => Math.max(400, deadline - Date.now())
    const onAbort = () => { this._destroy() }
    if (signal) {
      if (signal.aborted) throw abortError(signal)
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      await this._open({ signal, timeoutMs: Math.min(remaining(), 6000) })
      throwIfAborted(signal)
      try {
        await this._handshakeCurrent({ signal, timeoutMs: remaining() })
        this.handshakeMode = 'tdxlevel'
      } catch (error) {
        this._destroy()
        if (!(error instanceof BridgeError) || !['TDX_PROTOCOL_AUTH_FAILED', 'TDX_PROTOCOL_INCOMPATIBLE'].includes(error.code)) throw error
        throwIfAborted(signal)
        await this._open({ signal, timeoutMs: Math.min(remaining(), 6000) })
        await this._handshakeLegacy({ signal, timeoutMs: remaining() })
        this.handshakeMode = 'legacy'
      }
      throwIfAborted(signal)
      this.connected = true
      return this
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  async _open ({ signal, timeoutMs = this.timeoutMs } = {}) {
    this.buffer = Buffer.alloc(0)
    this.pending = []
    this.socket = net.createConnection({ host: this.host, port: this.port })
    this.socket.setNoDelay(true)
    this.socket.on('data', chunk => this._onData(chunk))
    this.socket.on('error', error => this._failAll(new BridgeError('TDX_SOCKET_ERROR', `行情连接错误：${this.host}:${this.port}`, { cause: error, retryable: true })))
    this.socket.on('close', () => this._failAll(new BridgeError('TDX_SOCKET_CLOSED', `行情连接已关闭：${this.host}:${this.port}`, { retryable: true })))
    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        fn(value)
      }
      const timer = setTimeout(() => {
        this._destroy()
        finish(reject, new BridgeError('TDX_CONNECT_TIMEOUT', `连接行情服务器超时：${this.host}:${this.port}`, { retryable: true }))
      }, Math.min(timeoutMs, 6000))
      const onAbort = () => {
        this._destroy()
        finish(reject, abortError(signal))
      }
      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.socket.once('connect', () => finish(resolve))
      this.socket.once('error', error => finish(reject, new BridgeError('TDX_CONNECT_FAILED', `无法连接行情服务器：${this.host}:${this.port}`, { cause: error, retryable: true })))
    })
  }

  async _handshakeCurrent ({ signal, timeoutMs = 10_000 } = {}) {
    const perStep = Math.max(800, Math.min(5000, timeoutMs))
    await this.request(CMD.INIT, { timeoutMs: perStep, label: 'init', signal })
    throwIfAborted(signal)
    const auth = await this.request(CMD.AUTH, { timeoutMs: perStep, label: 'auth', signal })
    if (auth.header[4] !== 0x0c || auth.header[5] !== 0x03) {
      throw new BridgeError('TDX_PROTOCOL_INCOMPATIBLE', '服务器未返回 tdxlevel 认证帧。', { retryable: true })
    }
    if (!(auth.body.length >= 2 && auth.body[0] === 0x01 && auth.body[1] === 0x00)) {
      const message = decodeGbk(auth.body).replace(/\0/g, '').trim()
      throw new BridgeError('TDX_PROTOCOL_AUTH_FAILED', `通达信服务器拒绝当前协议：${message || '版本校验失败'}`, {
        remediation: '服务器协议可能已升级；插件会自动回退到东方财富/雪球数据源并标记降级。',
        retryable: true,
      })
    }
  }

  async _handshakeLegacy ({ signal, timeoutMs = 15_000 } = {}) {
    const perStep = Math.max(800, Math.min(5000, Math.floor(timeoutMs / 3)))
    for (const packet of [CMD.LEGACY_SETUP_1, CMD.LEGACY_SETUP_2, CMD.LEGACY_SETUP_3]) {
      await this.request(packet, { timeoutMs: perStep, label: 'legacy-setup', signal })
      throwIfAborted(signal)
    }
  }

  _onData (chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    this._drain()
  }

  _drain () {
    while (this.pending.length) {
      if (this.buffer.length < 16) return
      if (this.buffer[0] !== 0xb1 || this.buffer[1] !== 0xcb) {
        this._failAll(new BridgeError('TDX_PROTOCOL_DESYNC', '行情响应帧头失步。', { retryable: true }))
        this._destroy()
        return
      }
      const zipSize = this.buffer.readUInt16LE(12)
      const unzipSize = this.buffer.readUInt16LE(14)
      if (this.buffer.length < 16 + zipSize) return
      const raw = this.buffer.subarray(0, 16 + zipSize)
      this.buffer = this.buffer.subarray(16 + zipSize)
      const waiter = this.pending.shift()
      waiter.cleanup?.()
      try {
        let body = raw.subarray(16)
        if (zipSize !== unzipSize) {
          try { body = zlib.inflateSync(body) } catch (error) {
            waiter.reject(new BridgeError('TDX_DECODE_FAILED', '行情响应解压失败。', { cause: error }))
            continue
          }
        }
        waiter.resolve({ header: raw.subarray(0, 16), body, host: this.host, port: this.port })
      } catch (error) {
        waiter.reject(error)
      }
    }
  }

  _failAll (error) {
    for (const waiter of this.pending.splice(0)) {
      waiter.cleanup?.()
      waiter.reject(error)
    }
  }

  _destroy () {
    this.connected = false
    try { this.socket?.destroy() } catch { /* ignore */ }
    this.socket = null
    this._failAll(new BridgeError('TDX_SOCKET_CLOSED', '行情连接已关闭。', { retryable: true }))
  }

  request (packet, { timeoutMs = this.timeoutMs, label = '', signal } = {}) {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new BridgeError('TDX_NOT_CONNECTED', '行情连接尚未建立。', { retryable: true }))
    }
    if (signal?.aborted) return Promise.reject(abortError(signal))
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, label, timer: null, signal: null, onAbort: null }
      // One teardown path: every settle removes the waiter from `pending`,
      // clears the deadline and detaches the abort listener, so no timer or
      // listener can outlive the request.
      waiter.cleanup = () => {
        const index = this.pending.indexOf(waiter)
        if (index >= 0) this.pending.splice(index, 1)
        if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null }
        if (waiter.onAbort && waiter.signal) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
          waiter.onAbort = null
        }
      }
      const settle = (fn, value) => { waiter.cleanup(); fn(value) }
      waiter.timer = setTimeout(() => settle(reject, new BridgeError(
        'TDX_REQUEST_TIMEOUT',
        `行情请求超时${label ? `（${label}）` : ''}：${this.host}:${this.port}`,
        { retryable: true },
      )), timeoutMs)
      if (signal) {
        waiter.signal = signal
        waiter.onAbort = () => settle(reject, abortError(signal))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.pending.push(waiter)
      this.socket.write(packet, error => {
        if (!error) return
        settle(reject, new BridgeError('TDX_SEND_FAILED', '发送行情请求失败。', { cause: error, retryable: true }))
      })
    })
  }

  close () {
    this.connected = false
    this._destroy()
  }
}

/**
 * A small pool of independent protocol connections. It rotates hosts on
 * failures, keeps sockets warm, and always retries on a fresh connection.
 */
export class TdxPool {
  constructor ({ hosts = [], size = 4, timeoutMs = BUDGET.requestMs, acquireTimeoutMs = BUDGET.poolWaitMs, connectBudgetMs = BUDGET.connectMs, logger = null } = {}) {
    this.hosts = hosts.filter(h => h && h.host).map(h => ({ host: h.host, port: Number(h.port) || 7709, name: h.name || '' }))
    this.size = Math.max(1, Math.min(12, size))
    this.timeoutMs = timeoutMs
    this.acquireTimeoutMs = Math.max(0, Number(acquireTimeoutMs) || 0)
    this.connectBudgetMs = Math.max(1_000, Number(connectBudgetMs) || BUDGET.connectMs)
    this.logger = logger
    this.idle = []
    this.all = []
    this.queue = []
    this.hostIndex = 0
    this.closed = false
    this.pendingCreates = 0
    // `inUse`/`queued`/`acquireTimeouts` make pool starvation observable from
    // tdx_doctor instead of looking like a silent hang.
    this.stats = {
      requests: 0, failures: 0, connects: 0, lastError: null, lastConnectedAt: null,
      inUse: 0, queued: 0, acquireTimeouts: 0,
    }
  }

  get readyCount () {
    return this.all.filter(c => c.connected).length
  }

  async _create ({ signal } = {}) {
    if (!this.hosts.length) {
      throw new BridgeError('TDX_NO_SERVERS', '没有可用的通达信行情服务器。', {
        remediation: '检查通达信 connect.cfg，或在插件配置中设置 serverHost/serverPort。',
      })
    }
    let lastError
    // A single connect sweep must never eat the caller's whole tool budget:
    // without a deadline, 8 hosts × 16s could exceed every tool timeout and the
    // Eastmoney fallback would never run.
    const deadline = Date.now() + Math.max(2_000, this.connectBudgetMs)
    const attempts = Math.min(this.hosts.length, 8)
    for (let attempt = 0; attempt < attempts; attempt++) {
      throwIfAborted(signal)
      const remaining = deadline - Date.now()
      if (remaining <= 500) break
      const h = this.hosts[(this.hostIndex + attempt) % this.hosts.length]
      const conn = new TdxConnection({ ...h, timeoutMs: Math.max(1_500, Math.min(this.timeoutMs, remaining)) })
      try {
        await conn.connect({ signal })
        throwIfAborted(signal)
        this.hostIndex = (this.hostIndex + attempt + 1) % this.hosts.length
        this.stats.connects += 1
        this.stats.lastConnectedAt = new Date().toISOString()
        this.all.push(conn)
        return conn
      } catch (error) {
        lastError = error
        conn.close()
        this.logger?.('warn', 'tdx_connect_failed', { host: h.host, port: h.port, error: error.message })
      }
    }
    this.stats.lastError = lastError?.message ?? 'connect failed'
    throw lastError ?? new BridgeError('TDX_CONNECT_FAILED', '无法连接任一通达信行情服务器。', { retryable: true })
  }

  /**
   * Take a connection for exclusive use. Never waits forever: a caller that has
   * to queue gets `TDX_POOL_TIMEOUT` after `acquireTimeoutMs`, and a caller that
   * carries an abort signal leaves the queue the moment it is aborted.
   */
  async acquire (options = {}) {
    const conn = await this._obtain(options)
    this.stats.inUse += 1
    return conn
  }

  async _obtain ({ signal, waitTimeoutMs = this.acquireTimeoutMs } = {}) {
    throwIfAborted(signal)
    if (this.closed) throw new BridgeError('TDX_POOL_CLOSED', '行情连接池已关闭。')
    if (this.idle.length) {
      const conn = this.idle.pop()
      if (conn.connected && conn.socket && !conn.socket.destroyed) return conn
      this._discard(conn)
    }
    if (this.all.length + this.pendingCreates < this.size) {
      // Reserve the slot before the (async) connect so a cold-start burst cannot
      // overshoot the pool size.
      this.pendingCreates += 1
      try {
        const conn = await this._create({ signal })
        if (signal?.aborted) {
          this._discard(conn)
          this._pump()
          throw abortError(signal)
        }
        return conn
      } finally {
        this.pendingCreates = Math.max(0, this.pendingCreates - 1)
      }
    }
    return await this._waitForConnection({ signal, waitTimeoutMs })
  }

  _waitForConnection ({ signal, waitTimeoutMs }) {
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, at: Date.now(), settled: false, timer: null, signal: null, onAbort: null }
      waiter.cleanup = () => {
        if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null }
        if (waiter.onAbort && waiter.signal) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
          waiter.onAbort = null
        }
      }
      const drop = () => {
        const index = this.queue.indexOf(waiter)
        if (index >= 0) this.queue.splice(index, 1)
        this.stats.queued = this.queue.length
      }
      waiter.settleWith = (fn, value) => {
        if (waiter.settled) return
        waiter.settled = true
        drop()
        waiter.cleanup()
        fn(value)
      }
      waiter.cancel = (error) => waiter.settleWith(reject, error)

      if (waitTimeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return
          this.stats.acquireTimeouts += 1
          waiter.cancel(new BridgeError(
            'TDX_POOL_TIMEOUT',
            `等待行情连接超时（${waitTimeoutMs}ms）：池上限 ${this.size}，在用 ${this.stats.inUse}，排队 ${this.queue.length}。`,
            {
              retryable: true,
              remediation: '稍后重试；若持续出现，运行 tdx_doctor 查看 protocol.pool 行。',
            },
          ))
        }, waitTimeoutMs)
      }
      if (signal) {
        if (signal.aborted) { waiter.settleWith(reject, abortError(signal)); return }
        waiter.signal = signal
        waiter.onAbort = () => waiter.cancel(abortError(signal))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.queue.push(waiter)
      this.stats.queued = this.queue.length
    })
  }

  /** Wake the oldest live waiter, if any. Settled waiters are skipped. */
  _takeWaiter () {
    while (this.queue.length) {
      const waiter = this.queue.shift()
      this.stats.queued = this.queue.length
      if (!waiter || waiter.settled) continue
      waiter.settled = true
      waiter.cleanup()
      return waiter
    }
    return null
  }

  _discard (conn) {
    try { conn.close() } catch { /* already closed */ }
    const index = this.all.indexOf(conn)
    if (index >= 0) this.all.splice(index, 1)
    // Defensive: a discarded connection must never be handed out from `idle`.
    const idleIndex = this.idle.indexOf(conn)
    if (idleIndex >= 0) this.idle.splice(idleIndex, 1)
  }

  release (conn) {
    if (!conn.connected || this.closed) {
      this._discard(conn)
      this._pump()
      return
    }
    conn.lastUsed = Date.now()
    const waiter = this._takeWaiter()
    if (waiter) waiter.resolve(conn)
    else this.idle.push(conn)
  }

  _pump () {
    if (this.closed) return
    const waiter = this._takeWaiter()
    if (!waiter) return
    this._obtain().then(waiter.resolve, waiter.reject)
  }

  /**
   * Run `fn(conn)` with a guaranteed hand-back.
   *
   * `finally` is the only place a connection is returned, so every exit path
   * (success, timeout, abort, protocol error) puts the connection back into the
   * idle set or destroys it. A connection can never silently disappear from the
   * reusable set — which is what previously starved the pool until restart.
   */
  async exec (fn, { retries = 1, signal, waitTimeoutMs } = {}) {
    let lastError
    for (let attempt = 0; attempt <= retries; attempt++) {
      throwIfAborted(signal)
      let conn = null
      let healthy = false
      let retryable = false
      try {
        conn = await this.acquire({ signal, waitTimeoutMs })
        this.stats.requests += 1
        const result = await fn(conn, { signal })
        healthy = true
        return result
      } catch (error) {
        this.stats.failures += 1
        this.stats.lastError = error?.message ?? String(error)
        lastError = error
        // A saturated pool is not a transient socket fault: retrying would just
        // wait another full budget, so surface it to the caller immediately.
        retryable = error instanceof BridgeError
          && error.retryable === true
          && error.code !== 'TDX_POOL_TIMEOUT'
      } finally {
        if (conn) {
          this.stats.inUse = Math.max(0, this.stats.inUse - 1)
          if (healthy && conn.connected && !signal?.aborted) {
            this.release(conn)
          } else {
            this._discard(conn)
            this._pump()
          }
        }
      }
      if (!retryable) break
    }
    throw lastError
  }

  async quotes (items, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildQuotesRequest(items), { label: 'quotes', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseQuotes(body, items)
    }, options)
  }

  async bars (params, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildBarsRequest(params), { label: 'bars', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseBars(body, { category: params.category, isIndex: Boolean(params.isIndex) })
    }, options)
  }

  async finance ({ market, code }, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildFinanceRequest({ market, code }), { label: 'finance', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseFinance(body)
    }, options)
  }

  async xdxr ({ market, code }, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildXdxrFrame({ market, code }), { label: 'xdxr', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseXdxr(body)
    }, options)
  }

  async securityCount (market, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildSecurityCountRequest(market), { label: 'count', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseSecurityCount(body)
    }, options)
  }

  async securityList (market, start, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildSecurityListRequest(market, start), { label: 'list', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseSecurityList(body)
    }, options)
  }

  async companyCategories ({ market, code }, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildCompanyCategoryRequest({ market, code }), { label: 'company-cats', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseCompanyCategories(body)
    }, options)
  }

  async companyContent ({ market, code, filename, offset = 0, length = 8000 }, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildCompanyContentRequest({ market, code, filename, offset, length }), { label: 'company-content', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseCompanyContent(body)
    }, options)
  }

  async minute ({ market, code }, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildMinuteRequest({ market, code }), { label: 'minute', timeoutMs: options.timeoutMs, signal: options.signal })
      return parseMinute(body)
    }, options)
  }

  async reportFile ({ filename, start = 0, length = 30000 }, options = {}) {
    return await this.exec(async conn => {
      const { body } = await conn.request(buildReportFileRequest({ filename, start, length }), { label: 'report-file', timeoutMs: options.timeoutMs, signal: options.signal })
      return body.subarray(4)
    }, options)
  }

  close () {
    this.closed = true
    for (const waiter of this.queue.splice(0)) {
      if (!waiter || waiter.settled) continue
      waiter.settled = true
      waiter.cleanup()
      waiter.reject(new BridgeError('TDX_POOL_CLOSED', '行情连接池已关闭。'))
    }
    this.stats.queued = 0
    this.stats.inUse = 0
    for (const conn of this.all.splice(0)) {
      try { conn.close() } catch { /* already closed */ }
    }
    this.idle = []
  }
}

export const MARKET = { SZ: 0, SH: 1, BJ: 2 }

export function inferMarket (code) {
  return marketOf(code)
}
