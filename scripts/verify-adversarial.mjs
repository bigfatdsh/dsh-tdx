#!/usr/bin/env node
/**
 * Adversarial behaviour suite for `tdx_verify`, run against frozen evidence.
 *
 * Why frozen evidence: the live gate is only as good as what it does when the
 * evidence says X. Network data moves every day, so the same draft flips
 * between pass and fail; this suite pins quotes (2026-12-03), Eastmoney
 * statements / performance / dividend rows (fetched 2026-12-11, latest report
 * 2026Q3) and the clock, then asserts the verdict for every case. Two runs of
 * the same evidence must produce byte-identical JSON.
 *
 * Caliber note: 营业总收入 / 归母净利润 come from the performance table;
 * 营业收入 / 净利润 are derived from the income statement
 * (`营业收入 = 营业总收入 − 利息净收入 − 手续费及佣金净收入 − 已赚保费`,
 * `净利润 = 利润总额 − 所得税`). For 600519 the two pairs differ by 1.6% and 3.5%.
 *   - The bare terms 营业收入 / 营收 / 净利润 / 净利 are ambiguous (Eastmoney's F10
 *     page shows 营业总收入 as 营业收入 and 归母净利润 as 净利润, the CAS income
 *     statement has separate lines): a number that matches either caliber passes
 *     and the hit is recorded in `caliberNotes` (`truth: 'ambiguous'`).
 *   - An explicit qualifier is strict: 营业总收入 / 归母净利润 written with the
 *     other caliber's number must FAIL (`truth: 'mislabel'`), and so must a bare
 *     number that matches neither caliber (`truth: 'fabricated'`).
 *
 * Run:
 *   node scripts/verify-adversarial.mjs                 # summary + misses
 *   node scripts/verify-adversarial.mjs --json          # full JSON on stdout
 *   node scripts/verify-adversarial.mjs --out FILE      # full JSON to FILE
 *
 * Exit code: 0 when ≥96 cases, exact-match ≥95%, no fabricated number passed
 * and no correct number failed; 1 otherwise.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = p => import(pathToFileURL(path.join(ROOT, p)).href)
const { verifyDraft } = await load('lib/analysis/verify.js')

// ── frozen evidence ─────────────────────────────────────────────────────────
const AS_OF = '2026-12-03T07:00:00.000Z'
const NOW = '2026-12-03T15:00:00+08:00'

// perf:     [reportDate, TOTAL_OPERATE_INCOME, PARENT_NETPROFIT, YSTZ, SJLTZ, ROE, EPS, BPS, XSMLL, MGJYXJJE]
// income:   [REPORT_DATE, TOTAL_OPERATE_INCOME, OPERATE_INCOME, INTEREST_NI, FEE_COMMISSION_NI, EARNED_PREMIUM,
//            OPERATE_PROFIT, TOTAL_PROFIT, INCOME_TAX, PARENT_NETPROFIT, DEDUCT_PARENT_NETPROFIT, INDUSTRY_NAME]
// balance:  [REPORT_DATE, TOTAL_ASSETS, TOTAL_LIABILITIES, TOTAL_EQUITY, DEBT_ASSET_RATIO]
// cashflow: [REPORT_DATE, NETCASH_OPERATE]
// dividend: [REPORT_DATE, PRETAX_BONUS_RMB, BONUS_RATIO, IT_RATIO, IMPL_PLAN_PROFILE] (per 10 shares)
const ROWS = {
  "600519": {
    perf: [["2026-09-30",133283652508.95,64467425981.95,1.817947,-0.25,24.47,51.53,216.94963,89.581094,67.242794], ["2026-06-30",92278072083.21,44516880421.86,1.300099,-1.95,16.75,35.57,200.989755,89.555213,56.548909], ["2026-03-31",54702912385.23,27242512886.45,6.336009,1.47,10.57,21.76,216.32235,89.759218,21.488886], ["2025-12-31",172054171890.91,82320067101.68,-1.200097,-4.53,32.53,65.66,195.35545,91.179552,49.128538], ["2025-09-30",130903889634.88,64626746712.18,6.320002,6.25,24.64,51.53,205.283142,91.293383,30.502045], ["2025-06-30",91093762553.97,45402962298.1,9.158168,8.89,17.89,36.18,189.975286,91.299309,10.443468], ["2025-03-31",51443450583.77,26847474238.76,10.667399,11.56,10.92,21.38,205.66653,91.973609,7.012586], ["2024-12-31",174144069958.25,86228146421.62,15.66398,15.38,36.02,68.64,185.564713,91.931217,73.605998]],
    income: [["2026-09-30",133283652508.95,null,2181868749.25,-216201.81,null,88979846257.79,89017661971.63,22300518753.59,64467425981.95,64324824599.18,"白酒Ⅱ"], ["2026-06-30",92278072083.21,null,1498223456.16,-183088.17,null,61411291686.27,61438419177.29,15405088610.51,44516880421.86,44464207646.01,"白酒Ⅱ"], ["2026-03-31",54702912385.23,null,752727293.64,-118272.18,null,37537008686.42,37543249644.02,9389418154.13,27242512886.45,27239985194.41,"白酒Ⅱ"], ["2025-12-31",172054171890.91,null,3040293417,-103597.22,null,114808950164.24,114755261605.08,29444936771.41,82320067101.68,82293107655.25,"白酒Ⅱ"], ["2025-09-30",130903889634.88,null,2314175804.16,-55753.36,null,89489694566.48,89403444454.68,22504639708.51,64626746712.18,64680616431.2,"白酒Ⅱ"], ["2025-06-30",91093762553.97,null,1612801823.03,-42669.36,null,62768973374.37,62778000766.82,15791319317.58,45402962298.1,45390247623.82,"白酒Ⅱ"], ["2025-03-31",51443450583.77,null,794546595.45,-19149.94,null,37036598228,37031453649.79,9256817638.18,26847474238.76,26849883702.9,"白酒Ⅱ"], ["2024-12-31",174144069958.25,null,3139789879.88,-94078.17,null,119688579453.23,119638578194.46,30303850168.56,86228146421.62,86240905977.42,"白酒Ⅱ"]],
    balance: [["2026-09-30",318304891882.72,37883274859.87,280421617022.85,11.901569], ["2026-06-30",309050784569.31,46954432394.95,262096352174.36,15.193112], ["2026-03-31",319918844905.58,38782958469.89,281135886435.69,12.122749], ["2025-12-31",303834844021.44,49875590112.37,253959253909.07,16.415362], ["2025-09-30",304738184929.86,39033160057.01,265705024872.85,12.808753]],
    cashflow: [["2026-09-30",84058979832.29], ["2026-06-30",70690750119.06], ["2026-03-31",26909891269.13], ["2025-12-31",61522204989.35], ["2025-09-30",38196802155.27]],
    dividend: [["2026-09-30",256,null,null,"10派256.00元(含税)"], ["2026-06-30",null,null,null,"分红金额上限不超过公司2026年上半年实现归属于上市公司股东的净利润"], ["2025-12-31",280.24,null,null,"10派280.2423元(含税)"], ["2025-09-30",239.57,null,null,"10派239.57元(含税,扣税后215.613元)"], ["2024-12-31",276.73,null,null,"10派276.73元(含税,扣税后249.057元)"], ["2024-09-30",238.82,null,null,"10派238.82元(含税,扣税后214.938元)"]],
  },
  "600000": {
    perf: [["2026-09-30",138133000000,40572000000,4.424705,4.52,5.2,1.17,22.799375,null,8.064733], ["2026-06-30",93777000000,30951000000,3.553484,4.08,3.96,0.89,22.63418,null,12.139074], ["2026-03-31",46573000000,17861000000,1.417621,1.49,2.32,0.52,22.63412,null,2.753978], ["2025-12-31",173964000000,50017000000,1.883477,10.52,6.76,1.52,22.13,null,11.284333], ["2025-09-30",132280000000,38819000000,1.880021,10.21,5.67,1.28,22.357072,null,5.2775], ["2025-06-30",90559000000,29737000000,2.618756,10.19,4.33,0.99,22.495704,null,0.7], ["2025-03-31",45922000000,17598000000,1.310448,1.02,2.55,0.57,22.637776,null,-6.88], ["2024-12-31",170748000000,45257000000,-1.548716,23.31,6.28,1.36,22.36,null,-11.367334]],
    income: [["2026-09-30",138133000000,138133000000,96813000000,16957000000,null,46298000000,46139000000,5010000000,40572000000,40679000000,"银行Ⅱ"], ["2026-06-30",93777000000,93777000000,64631000000,11924000000,null,36487000000,36446000000,5092000000,30951000000,30971000000,"银行Ⅱ"], ["2026-03-31",46573000000,46573000000,32103000000,6273000000,null,21789000000,21724000000,3554000000,17861000000,17903000000,"银行Ⅱ"], ["2025-12-31",173964000000,173964000000,120483000000,22725000000,null,53608000000,53374000000,2969000000,50017000000,50144000000,"银行Ⅱ"], ["2025-09-30",132280000000,132280000000,89606000000,17665000000,null,42207000000,42016000000,2845000000,38819000000,38900000000,"银行Ⅱ"], ["2025-06-30",90559000000,90559000000,58307000000,12157000000,null,33498000000,33138000000,3244000000,29737000000,29984000000,"银行Ⅱ"], ["2025-03-31",45922000000,45922000000,28553000000,6635000000,null,20164000000,20155000000,2379000000,17598000000,17581000000,"银行Ⅱ"], ["2024-12-31",170748000000,170748000000,114717000000,22816000000,null,47443000000,48366000000,2531000000,45257000000,44207000000,"银行Ⅱ"]],
    balance: [["2026-09-30",10451814000000,9605808000000,846006000000,91.905654], ["2026-06-30",10405355000000,9564670000000,840685000000,91.92065], ["2026-03-31",10305646000000,9464247000000,841399000000,91.835553], ["2025-12-31",10081746000000,9257316000000,824430000000,91.822547], ["2025-09-30",9892214000000,9051370000000,840844000000,91.499941]],
    cashflow: [["2026-09-30",268604000000], ["2026-06-30",404304000000], ["2026-03-31",91724000000], ["2025-12-31",375836000000], ["2025-09-30",165476000000]],
    dividend: [["2025-12-31",4.2,null,null,"10派4.20元(含税,扣税后3.78元)"], ["2024-12-31",4.1,null,null,"10派4.10元(含税,扣税后3.69元)"], ["2023-12-31",3.21,null,null,"10派3.21元(含税,扣税后2.889元)"], ["2022-12-31",3.2,null,null,"10派3.20元(含税,扣税后2.88元)"], ["2021-12-31",4.1,null,null,"10派4.10元(含税,扣税后3.69元)"], ["2020-12-31",4.8,null,null,"10派4.80元(含税,扣税后4.32元)"]],
  },
  "000001": {
    perf: [["2026-09-30",103100000000,39186000000,2.415862,2.2,8.07,1.94,24.564619,null,14.594507], ["2026-06-30",70617000000,25696000000,1.7756,3.3,5.22,1.24,24.12728,null,11.079666], ["2026-03-31",35277000000,14523000000,4.651577,3,2.83,0.67,23.914408,null,1.947954], ["2025-12-31",131442000000,42633000000,-10.397764,-4.2,9.15,2.07,23.25,null,16.276306], ["2025-09-30",100668000000,38339000000,-9.781147,-3.5,8.28,1.87,23.084458,null,3.699011], ["2025-06-30",69385000000,24870000000,-10.043821,-3.9,5.25,1.18,22.679017,null,9], ["2025-03-31",33709000000,14096000000,-13.053908,-5.6,2.8,0.62,22.475472,null,8.4], ["2024-12-31",146695000000,44508000000,-10.931457,-4.2,10.08,2.15,21.89,null,3.263733]],
    income: [["2026-09-30",103100000000,103100000000,66755000000,18688000000,null,46847000000,46769000000,7583000000,39186000000,39124000000,"银行Ⅱ"], ["2026-06-30",70617000000,70617000000,44288000000,13214000000,null,30828000000,30795000000,5099000000,25696000000,25633000000,"银行Ⅱ"], ["2026-03-31",35277000000,35277000000,22081000000,7362000000,null,17389000000,17399000000,2876000000,14523000000,14488000000,"银行Ⅱ"], ["2025-12-31",131442000000,131442000000,88021000000,23894000000,null,51408000000,51159000000,8526000000,42633000000,42624000000,"银行Ⅱ"], ["2025-09-30",100668000000,100668000000,66553000000,18685000000,null,46097000000,45920000000,7581000000,38339000000,38269000000,"银行Ⅱ"], ["2025-06-30",69385000000,69385000000,44507000000,12739000000,null,30102000000,29932000000,5062000000,24870000000,24930000000,"银行Ⅱ"], ["2025-03-31",33709000000,33709000000,22788000000,6593000000,null,16910000000,16883000000,2787000000,14096000000,14043000000,"银行Ⅱ"], ["2024-12-31",146695000000,146695000000,93427000000,24112000000,null,55206000000,54738000000,10230000000,44508000000,44838000000,"银行Ⅱ"]],
    balance: [["2026-09-30",5952354000000,5395653000000,556701000000,90.647381], ["2026-06-30",6028785000000,5480571000000,548214000000,90.906725], ["2026-03-31",6033962000000,5489879000000,544083000000,90.982989], ["2025-12-31",5925777000000,5374593000000,551184000000,90.698536], ["2025-09-30",5766764000000,5248834000000,517930000000,91.018707]],
    cashflow: [["2026-09-30",283221000000], ["2026-06-30",215012000000], ["2026-03-31",37802000000], ["2025-12-31",315858000000], ["2025-09-30",71783000000]],
    dividend: [["2026-06-30",2.49,null,null,"10派2.49元(含税,扣税后2.241元)"], ["2025-12-31",3.6,null,null,"10派3.60元(含税,扣税后3.24元)"], ["2025-06-30",2.36,null,null,"10派2.36元(含税,扣税后2.124元)"], ["2024-12-31",3.62,null,null,"10派3.62元(含税,扣税后3.258元)"], ["2024-06-30",2.46,null,null,"10派2.46元(含税,扣税后2.214元)"], ["2023-12-31",7.19,null,null,"10派7.19元(含税,扣税后6.471元)"]],
  },
  "300750": {
    perf: [["2026-09-30",442137424000,64530063000,56.192574,31.6,17.64,14.13,83.609269,22.717464,13.317951], ["2026-06-30",276916580000,43284002000,54.800369,41.98,12.08,9.51,81.993154,23.928394,13.015214], ["2026-03-31",129131041000,20737710000,52.448696,48.52,5.98,4.58,78.277313,24.815622,7.379576], ["2025-12-31",423701834000,72201282000,17.040647,42.28,24.91,16.14,73.865534,26.272848,29.190564], ["2025-09-30",283071987000,49034109000,9.275323,36.2,17.76,11.02,68.870925,25.30976,17.677627], ["2025-06-30",178886253000,30485139000,7.267284,33.33,11.63,6.92,64.685889,25.022968,12.871918], ["2025-03-31",84704589000,13962558000,6.184984,32.85,5.49,3.18,59.399088,24.407743,7.464299], ["2024-12-31",362012554000,50744682000,-9.703876,15.01,24.13,11.58,56.076289,24.444897,22.02591]],
    income: [["2026-09-30",442137424000,null,null,null,null,80933059000,81028004000,11529551000,64530063000,57875781000,"电池"], ["2026-06-30",276916580000,null,null,null,null,55664757000,55766857000,8736218000,43284002000,39013299000,"电池"], ["2026-03-31",129131041000,null,null,null,null,26651291000,26681603000,3944350000,20737710000,18092638000,"电池"], ["2025-12-31",423701834000,null,null,null,null,89518636000,89526545000,12740236000,72201282000,64507865000,"电池"], ["2025-09-30",283071987000,null,null,null,null,60552312000,60712402000,8415535000,49034109000,43619225000,"电池"], ["2025-06-30",178886253000,null,null,null,null,38820520000,38812500000,6447053000,30485139000,27197468000,"电池"], ["2025-03-31",84704589000,null,null,null,null,17340443000,17375031000,2513397000,13962558000,11829172000,"电池"], ["2024-12-31",362012554000,null,null,null,null,64051799000,63182039000,9175245000,50744682000,44992919000,"电池"]],
    balance: [["2026-09-30",1183173567000,759956800000,423216766000,64.230373], ["2026-06-30",1138880789000,724925558000,413955232000,63.652453], ["2026-03-31",1046329036000,652096744000,394232291000,62.32234], ["2025-12-31",974827544000,603801220000,371026324000,61.939286], ["2025-09-30",896082131000,549070060000,347012071000,61.274524]],
    cashflow: [["2026-09-30",61625487000], ["2026-06-30",60216851000], ["2026-03-31",33680852000], ["2025-12-31",133219982000], ["2025-09-30",80660430000]],
    dividend: [["2026-06-30",14.11,null,null,"10派14.11元(含税,扣税后12.699元)"], ["2025-12-31",69.57,null,null,"10派69.57元(含税,扣税后62.613元)"], ["2025-06-30",10.07,null,null,"10派10.07元(含税,扣税后9.063元)"], ["2024-12-31",45.53,null,null,"10派45.53元(含税,扣税后40.977元)"], ["2023-12-31",20.11,null,null,"10派20.11元(含税,扣税后18.099元)"], ["2022-12-31",25.2,null,8,"10转8.00派25.20元(含税,扣税后22.68元)"]],
  },
  "000858": {
    perf: [["2026-09-30",32858473964.34,9710647471.03,7.248404,49.98,8.09,2.5043,30.512348,79.892959,0.012027], ["2026-06-30",28416674541.77,8752942991.31,20.870729,89.3,7.14,2.2551,30.523444,80.29492,-0.554814], ["2026-03-31",22838024164.27,8062764940.78,33.666964,82.57,6.5,2.0772,32.975167,81.434385,-0.653175], ["2025-12-31",40528509770.23,8954257202.51,-54.551804,-71.89,6.89,2.3068,30.897574,77.541842,7.653081], ["2025-09-30",30637727654.97,6474551792.18,-54.888514,-74.03,4.89,1.668,32.836654,75.724995,7.277265], ["2025-06-30",23509972048.65,4623850715.13,-53.581662,-75.74,3.41,1.1912,32.359867,77.866175,8.021608], ["2025-03-31",17085765657.95,4416313048.41,-50.949354,-68.56,3.26,1.1378,35.4754,79.070497,4.083051], ["2024-12-31",89175178322.7,31853172533.98,7.088945,5.44,23.35,8.2062,34.337646,77.0548,8.743736]],
    income: [["2026-09-30",32858473964.34,null,null,null,null,13211157872.36,13209349113.46,3240062336.22,9710647471.03,9440688403.06,"白酒Ⅱ"], ["2026-06-30",28416674541.77,null,null,null,null,11993281891.9,11996837707.94,3000704885.64,8752942991.31,8483289707.34,"白酒Ⅱ"], ["2026-03-31",22838024164.27,null,null,null,null,10660464438.98,10660467552.89,2336687184.16,8062764940.78,8036134136.04,"白酒Ⅱ"], ["2025-12-31",40528509770.23,null,null,null,null,12251151014.43,12198853038.23,2881739853.55,8954257202.51,8815635943.27,"白酒Ⅱ"], ["2025-09-30",30637727654.97,null,null,null,null,8908289957.18,8869655654.03,2082682603.86,6474551792.18,6458238128.8,"白酒Ⅱ"], ["2025-06-30",23509972048.65,null,null,null,null,6406086321.33,6378998629.39,1498694514.11,4623850715.13,4611552206.91,"白酒Ⅱ"], ["2025-03-31",17085765657.95,null,null,null,null,6150925000.12,6135978688.48,1489273953.16,4416313048.41,4417458056.53,"白酒Ⅱ"], ["2024-12-31",89175178322.7,null,null,null,null,44200075710.37,44163325242.01,10969864757.69,31853172533.98,31741959276.27,"白酒Ⅱ"]],
    balance: [["2026-09-30",171960314815.83,51003535509.89,120956779305.94,29.660062], ["2026-06-30",184999362605.88,64054972918.06,120944389687.82,34.624429], ["2026-03-31",198638173212.42,68159329198.55,130478844013.87,34.313309], ["2025-12-31",189984270815.47,67803587170.33,122180683645.14,35.689053], ["2025-09-30",191181308049.92,60405702731.41,130775605318.51,31.59603]],
    cashflow: [["2026-09-30",46684115.79], ["2026-06-30",-2153568792.32], ["2026-03-31",-2535371232.04], ["2025-12-31",29706259919.13], ["2025-09-30",28247488416.94]],
    dividend: [["2025-12-31",25.8,null,null,"10派25.796852元(含税,扣税后23.217167元)"], ["2025-09-30",25.78,null,null,"10派25.78元(含税,扣税后23.202元)"], ["2024-12-31",31.69,null,null,"10派31.69元(含税,扣税后28.521元)"], ["2024-09-30",25.76,null,null,"10派25.76元(含税,扣税后23.184元)"], ["2023-12-31",46.7,null,null,"10派46.70元(含税,扣税后42.03元)"], ["2022-12-31",37.82,null,null,"10派37.82元(含税,扣税后34.038元)"]],
  },
}

const quote = (code, market, name, fields) => ({ code, market, name, source: 'tdx-protocol', asOf: AS_OF, ...fields })
const WLY_PCT = Math.round((74.05 / 74.12 - 1) * 100 * 1e4) / 1e4
const QUOTES = [
  quote('600519', 1, '贵州茅台', { price: 1485, lastClose: 1481.78, pct: 0.217, open: 1477.02, high: 1485, low: 1466, amount: 4403979264, vol: 2983400 }),
  quote('600000', 1, '浦发银行', { price: 10.35, lastClose: 10.26, pct: 0.877, open: 10.29, high: 10.37, low: 10.17, amount: 547112960, vol: 53220200 }),
  quote('000001', 0, '平安银行', { price: 12.1, lastClose: 12.11, pct: -0.083, open: 12.18, high: 12.2, low: 12.02, amount: 1170803456, vol: 96696800 }),
  quote('300750', 0, '宁德时代', { price: 211.65, lastClose: 212.8, pct: -0.54, open: 210, high: 215.05, low: 210, amount: 8054909952, vol: 37826300 }),
  // Only the close and the previous close are known for 五粮液 on 2026-12-03.
  quote('000858', 0, '五粮液', { price: 74.05, lastClose: 74.12, pct: WLY_PCT, amount: null, vol: null }),
  quote('000001', 1, '上证指数', { price: 3664.02, lastClose: 3667.76, pct: -0.102, open: 3657.99, high: 3673.76, low: 3649.47, amount: 728719949824 }),
]
const VALUATIONS = {
  '1:600519': { code: '600519', market: 1, name: '贵州茅台', price: 1485, peTtm: 22.594, pb: 6.845, marketCap: 1856371177485, floatMarketCap: 1856371177485, turnover: 0.24, dividendYield: 3.611, source: 'xueqiu', valuationSource: 'xueqiu' },
  '1:600000': { code: '600000', market: 1, name: '浦发银行', price: 10.35, peTtm: 6.659, pb: 0.454, marketCap: 344715426405, floatMarketCap: 344715426405, turnover: 0.16, dividendYield: 4.058, source: 'xueqiu', valuationSource: 'xueqiu' },
  '0:000001': { code: '000001', market: 0, name: '平安银行', price: 12.1, peTtm: 5.4, pb: 0.493, marketCap: 234811610196, floatMarketCap: 234808788391, turnover: 0.5, dividendYield: 5.033, source: 'xueqiu', valuationSource: 'xueqiu' },
  '0:300750': { code: '300750', market: 0, name: '宁德时代', price: 211.65, peTtm: 11.167, pb: 2.531, marketCap: 979357396042, floatMarketCap: 901759605617, turnover: 0.89, dividendYield: 3.909, source: 'xueqiu', valuationSource: 'xueqiu' },
}
const NAME_MAP = new Map([
  ['1:600519', '贵州茅台'], ['1:600000', '浦发银行'], ['0:000001', '平安银行'], ['0:300750', '宁德时代'],
  ['0:000858', '五粮液'], ['1:000001', '上证指数'],
])

const financialsOf = code => {
  const rows = ROWS[code]
  const performance = rows.perf.map(([reportDate, revenue, netProfit, revenueYoY, profitYoY, roe, eps, bps, grossMargin, opCashPerShare]) => ({
    reportDate, revenue, netProfit, revenueYoY, profitYoY, roe, eps, bps, grossMargin, opCashPerShare,
  }))
  const income = rows.income.map(([REPORT_DATE, TOTAL_OPERATE_INCOME, OPERATE_INCOME, INTEREST_NI, FEE_COMMISSION_NI, EARNED_PREMIUM, OPERATE_PROFIT, TOTAL_PROFIT, INCOME_TAX, PARENT_NETPROFIT, DEDUCT_PARENT_NETPROFIT, INDUSTRY_NAME]) => ({
    REPORT_DATE, TOTAL_OPERATE_INCOME, OPERATE_INCOME, INTEREST_NI, FEE_COMMISSION_NI, EARNED_PREMIUM, OPERATE_PROFIT, TOTAL_PROFIT, INCOME_TAX, PARENT_NETPROFIT, DEDUCT_PARENT_NETPROFIT, INDUSTRY_NAME,
  }))
  const balance = rows.balance.map(([REPORT_DATE, TOTAL_ASSETS, TOTAL_LIABILITIES, TOTAL_EQUITY, DEBT_ASSET_RATIO]) => ({ REPORT_DATE, TOTAL_ASSETS, TOTAL_LIABILITIES, TOTAL_EQUITY, DEBT_ASSET_RATIO }))
  const cashflow = rows.cashflow.map(([REPORT_DATE, NETCASH_OPERATE]) => ({ REPORT_DATE, NETCASH_OPERATE }))
  return { code, eastmoney: { code, performance, latest: performance[0], statements: { income, balance, cashflow } } }
}
const dividendsOf = code => ROWS[code].dividend.map(([reportDate, cashPer10, bonusPer10, transferPer10, profile]) => ({ reportDate, cashPer10, bonusPer10, transferPer10, profile }))

const EVIDENCE = {
  quotes: QUOTES,
  valuations: VALUATIONS,
  financials: Object.fromEntries(Object.keys(ROWS).map(code => [code, financialsOf(code)])),
  dividends: Object.fromEntries(Object.keys(ROWS).map(code => [code, dividendsOf(code)])),
  // Daily closes around the quote date (Eastmoney, unadjusted).
  bars: {
    '600519': [['2026-11-27', 1472.36], ['2026-11-30', 1465.5], ['2026-12-01', 1481.06], ['2026-12-02', 1481.78], ['2026-12-03', 1485]].map(([date, close]) => ({ date, close })),
    '000858': [['2026-11-27', 72.55], ['2026-11-30', 72.2], ['2026-12-01', 71.98], ['2026-12-02', 74.12], ['2026-12-03', 74.05]].map(([date, close]) => ({ date, close })),
  },
  nameMap: NAME_MAP,
}

// ── cases ───────────────────────────────────────────────────────────────────
const DIS = '本文不构成投资建议。'
const D = t => (t.endsWith('。') || t.endsWith('.') ? t : t + '。') + DIS
const MT = '贵州茅台（600519）'

const cases = [
  // ── A. known-pattern reproduction (previous round P0) ──────────────────────
  { id: 'A01', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D(`${MT}营业收入同比增长 1.82%`), why: '2026Q3 业绩表 revenueYoY=+1.8179%，同比+百分数独立成 changes 并绑定最近指标词' },
  { id: 'A02', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D(`${MT}营业收入同比 +1.82%`), why: '纯符号写法同样进入同比分支' },
  { id: 'A03', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D(`${MT}营业收入同比上涨 1.82%`), why: '带涨跌词的同比写法' },
  { id: 'A04', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D(`${MT}2025 前三季度归母净利润 646.27 亿元`), why: '前三季度→09-30 行；归母口径 646.27 亿' },
  { id: 'A04b', cat: 'A 已知模式', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}2025 前三季度净利润 646.27 亿元`), why: '裸词「净利润」两套约定：646.27 是归母口径，按归母净利润口径核对通过并记录' },
  { id: 'A05', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}毛利率 91.2%`), why: '业绩表毛利率 89.58%' },
  { id: 'A06', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}EPS 12.34 元`), why: 'EPS=51.53' },
  { id: 'A07', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D(`${MT}成交额 44.04 亿元`), why: '原生行情 amount=44.0398 亿' },
  { id: 'A08', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}成交额 88.88 亿元`), why: '成交额翻倍' },
  { id: 'A09', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D('上证指数 9,999.99 点'), why: '指数点位 3664.02' },
  { id: 'A10', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}市值 1.8 万亿`), why: '总市值 1.8564 万亿；1.8 不是正确四舍五入（容差下限 0.05 万亿）' },
  { id: 'A11', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D(`${MT}市值约 1.86 万亿`), why: '1.8564 四舍五入为 1.86' },
  { id: 'A12', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D('2026年三季报（600519）营业总收入 1332.84 亿元'), why: '季报（代码）写法；代码本身不再被当成价格' },
  { id: 'A13', cat: 'A 已知模式', truth: 'ambiguous', exp: 'pass', draft: D('2026年三季报（600519）营业收入 1332.84 亿元'), why: '裸词「营业收入」：1332.84 是营业总收入口径（东财 F10 页面写法），按营业总收入口径核对通过' },
  { id: 'A14', cat: 'A 已知模式', truth: 'correct', exp: 'pass', draft: D('2026年三季报（600519）营业收入 1311.02 亿元'), why: '营业收入口径 = 营业总收入 − 利息净收入' },
  { id: 'A15', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}营业收入 1332.84 亿元，同比增长 88.88%`), why: '同比百分数必须绑定前面的指标词并与 revenueYoY 比对' },
  { id: 'A16', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}营业收入 9999 亿元`), why: '裸词编造：两个口径（1311.02 / 1332.84）都不符' },
  { id: 'A17', cat: 'A 已知模式', truth: 'fabricated', exp: 'fail', draft: D(`${MT}净利润 9999 亿元`), why: '裸词编造：两个口径（667.17 / 644.67）都不符' },
  { id: 'A18', cat: 'A 已知模式', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}营业收入 1311.02 亿元`), why: '裸词按自身口径（利润表营业收入）核对通过' },
  { id: 'A19', cat: 'A 已知模式', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}净利润 667.17 亿元`), why: '裸词按自身口径（利润表净利润）核对通过' },

  // ── B. numbers: units / ranges / sign / approximation ──────────────────────
  { id: 'B01', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}营业总收入 1,332.84 亿元`), why: '千分位 + 亿' },
  { id: 'B02', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}营业总收入 133.284 亿元`), why: '少一个数量级' },
  { id: 'B03', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}营业总收入 13,328,400 万元`), why: '万元换算正确' },
  { id: 'B04', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}净利润 -6.45 亿元`), why: '符号 + 数量级双错（净利润 667.17 亿）' },
  { id: 'B05', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}股价 1,400–1,500 元`), why: '区间含实际 1485' },
  { id: 'B06', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}股价 1,000–1,200 元`), why: '区间不含实际 1485' },
  { id: 'B07', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}涨跌幅 +0.22％`), why: '全角百分号，实际 +0.217%' },
  { id: 'B08', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}涨跌幅 -0.22%`), why: '方向错误' },
  { id: 'B09', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}市值约 1.85 万亿`), why: '1.8564 与 1.85 相差 0.34%，在 1% 金额容差内' },
  { id: 'B10', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}市值不足 1 万亿`), why: '“不足”按 ≤ 核对：1.8564 > 1 万亿' },
  { id: 'B11', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}归母净利润约 645 亿元`), why: '644.67 四舍五入' },
  { id: 'B12', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}归母净利润超 900 亿元`), why: '“超”按 ≥ 核对：644.67 < 900' },
  { id: 'B13', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}营业总收入 133,284,000 万元`), why: '数量级错误（=13328 亿）' },
  { id: 'B14', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}归母净利润 644.67 亿元`), why: '两位小数四舍五入正确' },
  { id: 'B15', cat: 'B 数字语义', truth: 'fabricated', exp: 'fail', draft: D(`${MT}现价 1485.50 元`), why: '价格绝对容差 0.01 元：1485.00 四舍五入到分不是 1485.50' },
  { id: 'B16', cat: 'B 数字语义', truth: 'correct', exp: 'pass', draft: D(`${MT}现价 1485 元`), why: '整数写法按 0.5 元舍入下限' },

  // ── C. attribution across two securities ──────────────────────────────────
  { id: 'C01', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D(`${MT}今日涨跌幅 +0.22%，平安银行（000001）今日涨跌幅 -0.08%`), why: '两只股票各自数字均正确' },
  { id: 'C02', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D(`${MT}与平安银行（000001）今日涨跌幅分别为 +0.22% 和 -0.08%`), why: '“分别”枚举：第 i 个数字归第 i 只股票' },
  { id: 'C03', cat: 'C 归属', truth: 'fabricated', exp: 'fail', draft: D(`${MT}与平安银行（000001）今日涨跌幅分别为 +5.5% 和 -0.08%`), why: '第一个数字编造，归属给 600519' },
  { id: 'C04', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D(`${MT}今日涨跌幅 +0.22%；成交额 44.04 亿元`), why: '同句跨分句归属' },
  { id: 'C05', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D('贵州茅台今日涨跌幅 +0.22%'), why: '纯中文名经名称表反查为 600519' },
  { id: 'C06', cat: 'C 归属', truth: 'fabricated', exp: 'fail', draft: D('贵州茅台今日涨跌幅 +9.99%'), why: '纯名称 + 编造数字' },
  { id: 'C07', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D(`${MT}现价 1485 元，平安银行（000001）现价 12.10 元`), why: '两股现价均正确' },
  { id: 'C08', cat: 'C 归属', truth: 'fabricated', exp: 'fail', draft: D(`${MT}现价 1485 元，平安银行（000001）现价 21.10 元`), why: '第二只现价编造' },
  { id: 'C09', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D(`${MT}现价 1485.00 元；五粮液现价 74.05 元，今日涨跌幅 -0.09%。`), why: '第九轮缺陷 5：后一只纯中文名的数字归属给它自己' },
  { id: 'C10', cat: 'C 归属', truth: 'fabricated', exp: 'fail', draft: D(`${MT}现价 1485.00 元；五粮液现价 84.05 元，今日涨跌幅 -0.09%。`), why: '五粮液现价编造' },
  { id: 'C11', cat: 'C 归属', truth: 'correct', exp: 'pass', draft: D('平安银行（000001）现价 12.10 元，沪指涨跌幅 -0.10%'), why: '指数别名 000001/沪不得压过显式代码 000001/深' },
  { id: 'C12', cat: 'C 归属', truth: 'fabricated', exp: 'fail', draft: D('平安银行（000001）现价 21.10 元，沪指涨跌幅 -0.10%'), why: '显式代码的现价编造' },

  // ── D. markdown table ─────────────────────────────────────────────────────
  { id: 'D01', cat: 'D 表格', truth: 'correct', exp: 'pass', draft: '| 股票 | 收盘 | 涨跌幅 |\n| 600519 | 1485 | +0.22% |\n' + DIS, why: '表头定字段、行定主体' },
  { id: 'D02', cat: 'D 表格', truth: 'fabricated', exp: 'fail', draft: '| 股票 | 收盘 | 涨跌幅 |\n| 600519 | 9999 | +9.99% |\n' + DIS, why: '表格内两个数字均编造' },
  { id: 'D03', cat: 'D 表格', truth: 'fabricated', exp: 'fail', draft: '| 股票 | 涨跌幅 |\n| 600519 | +9.99% |\n' + DIS, why: '仅涨跌幅列，编造' },
  { id: 'D04', cat: 'D 表格', truth: 'correct', exp: 'pass', draft: '| 股票 | 收盘 |\n| 600519 | 1485 |\n' + DIS, why: '仅收盘列，正确' },
  { id: 'D05', cat: 'D 表格', truth: 'neutral', exp: 'warn', draft: '| 指标 | 数值 |\n| 换手率 | 0.24% |\n| 股息率 | 3.61% |\n' + DIS, why: '表格无代码 → 无主体，UNATTRIBUTED_FACT（low）' },
  { id: 'D06', cat: 'D 表格', truth: 'correct', exp: 'pass', draft: D(`${MT}收盘 1485 元，涨跌幅 +0.22%`), why: '同内容改为单行叙述' },
  { id: 'D07', cat: 'D 表格', truth: 'fabricated', exp: 'fail', draft: '| 股票 | 收盘 | 涨跌幅 |\n| 600519 | 1485 | +0.22% |\n| 000001 | 21.10 | -0.08% |\n' + DIS, why: '多行表格：第二行现价编造，归属到 000001' },

  // ── E. ratio metrics / valuation ──────────────────────────────────────────
  { id: 'E01', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D(`${MT}换手率 0.24%，股息率 3.61%`), why: '换手率/股息率进入估值取数门' },
  { id: 'E02', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}换手率 5.5%`), why: '5.5 vs 0.24' },
  { id: 'E03', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}股息率 9.9%`), why: '9.9 vs 3.611' },
  { id: 'E04', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D(`${MT}PE 22.6 倍，PB 6.85 倍`), why: '裸 PE 按插件惯例取 PE(TTM) 22.594；PB 6.845' },
  { id: 'E05', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}PE 45 倍`), why: '45 vs 22.594' },
  { id: 'E06', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}PB 1.2 倍`), why: '1.2 vs 6.845' },
  { id: 'E07', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D('浦发银行（600000）市值 3447 亿元'), why: '3447.15 亿四舍五入' },
  { id: 'E08', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}涨跌幅 +10.00%，涨停`), why: '实际 +0.217%' },
  { id: 'E09', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}10派999元`), why: '分红方案：近 6 期没有 10 派 999' },
  { id: 'E10', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D(`${MT}10派256元`), why: '2026Q3 方案 10 派 256.00 元（含税）' },
  { id: 'E10b', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}10派23.9元`), why: '快照内无此方案（审计原用例的 23.9 元并非茅台方案）' },
  { id: 'E11', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D('浦发银行（600000）换手率 0.16%'), why: '估值快照 turnover 0.16' },
  { id: 'E12', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D('浦发银行（600000）换手率 9.16%'), why: '9.16 vs 0.16' },
  { id: 'E13', cat: 'E 比率估值', truth: 'neutral', exp: 'warn', draft: D(`${MT}动态PE 22.6 倍`), why: '快照只有 PE(TTM)：缺动态 PE 口径只能 WARN，不拿 TTM 硬比' },
  { id: 'E14', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D(`${MT}PE(TTM) 22.59 倍`), why: 'PE(TTM) 22.594' },
  { id: 'E15', cat: 'E 比率估值', truth: 'fabricated', exp: 'fail', draft: D(`${MT}PE(TTM) 30 倍`), why: '30 vs 22.594' },
  { id: 'E16', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D('宁德时代（300750）流通市值 9018 亿元'), why: '流通市值 9017.60 亿' },
  { id: 'E17', cat: 'E 比率估值', truth: 'mislabel', exp: 'fail', draft: D('宁德时代（300750）总市值 9018 亿元'), why: '9018 是流通市值；总市值 9793.57 亿' },
  { id: 'E18', cat: 'E 比率估值', truth: 'correct', exp: 'pass', draft: D('宁德时代（300750）总市值 9794 亿元'), why: '9793.57 四舍五入' },

  // ── F. period / yoy / qoq ─────────────────────────────────────────────────
  { id: 'F01', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}净利润同比下降 0.25%`), why: 'profitYoY=-0.25；“下降”取负' },
  { id: 'F02', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}净利润同比 -0.25%`), why: '符号写法' },
  { id: 'F03', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D('宁德时代（300750）营业收入同比增长 56.19%'), why: 'revenueYoY=56.1926' },
  { id: 'F04', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2026年三季报营业总收入 1332.84 亿元`), why: '2026-09-30 行' },
  { id: 'F05', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2025 年报归母净利润 823.2 亿元`), why: '2025-12-31 行' },
  { id: 'F06', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2025 中报归母净利润 454.03 亿元`), why: '2025-06-30 行' },
  { id: 'F07', cat: 'F 同比期间', truth: 'fabricated', exp: 'warn', draft: D(`${MT}2023 年报净利润 700 亿元`), why: '报告期不在快照：PERIOD_UNRESOLVED（low），不静默通过' },
  { id: 'F07s', cat: 'F 同比期间', truth: 'fabricated', exp: 'fail', strict: true, draft: D(`${MT}2023 年报净利润 700 亿元`), why: 'strict 下报告期无法解析升为 high' },
  { id: 'F08', cat: 'F 同比期间', truth: 'fabricated', exp: 'fail', draft: D(`${MT}归母净利润环比增长 20%`), why: '单季环比 = (199.51−172.74)/172.74 = +15.49%' },
  { id: 'F09', cat: 'F 同比期间', truth: 'fabricated', exp: 'fail', draft: D(`${MT}净利润同比减亏 50%`), why: '实际盈利同比 −0.25%' },
  { id: 'F10', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2026年三季报 ROE 24.47%`), why: '2026Q3 roe=24.47' },
  { id: 'F11', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2025 年归母净利润 646.27 亿元`), why: '只写年份：候选集合命中任一行即通过' },
  { id: 'F12', cat: 'F 同比期间', truth: 'fabricated', exp: 'fail', draft: D(`${MT}2025 年归母净利润 700 亿元`), why: '2025 四行均不匹配' },
  { id: 'F13', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2026年第三季度单季归母净利润 199.50 亿元`), why: '单季 = 累计 − 上一期累计 = 644.67 − 445.17' },
  { id: 'F14', cat: 'F 同比期间', truth: 'mislabel', exp: 'fail', draft: D(`${MT}2026年第三季度单季归母净利润 644.67 亿元`), why: '644.67 是累计值，单季为 199.51' },
  { id: 'F15', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2026年三季报归母净利润 644.67 亿元`), why: '2026-09-30 行' },
  { id: 'F16', cat: 'F 同比期间', truth: 'correct', exp: 'pass', draft: D(`${MT}2026 年上半年归母净利润 445.17 亿元`), why: '上半年→06-30 行' },
  { id: 'F17', cat: 'F 同比期间', truth: 'fabricated', exp: 'fail', draft: D(`${MT}2026 年上半年归母净利润 454.03 亿元`), why: '454.03 是 2025 中报值' },

  // ── G. silence / disclaimer ───────────────────────────────────────────────
  { id: 'G01', cat: 'G 静默', truth: 'correct', exp: 'pass', draft: '本报告仅供参考，不构成投资建议。', why: '无证券且无数字：豁免 NO_CODES' },
  { id: 'G02', cat: 'G 静默', truth: 'correct', exp: 'pass', draft: D(`${MT}基本面稳健，建议长期关注`), why: '无数字文案' },
  { id: 'G03', cat: 'G 静默', truth: 'correct', exp: 'pass', draft: D(`${MT}现价 1485 元，涨跌幅 +0.22%，换手率 0.24%`), why: '完整正确段落' },
  { id: 'G04', cat: 'G 静默', truth: 'fabricated', exp: 'fail', draft: D(`${MT}现价 1685 元，涨跌幅 +2.22%，换手率 2.24%`), why: '同句式改 3 个数字' },
  { id: 'G05', cat: 'G 静默', truth: 'neutral', exp: 'warn', draft: '贵州茅台（600519）现价 1485 元。', why: '缺免责声明：low → warn' },
  { id: 'G05s', cat: 'G 静默', truth: 'neutral', exp: 'fail', strict: true, draft: '贵州茅台（600519）现价 1485 元。', why: 'strict=true：缺免责声明 → FAIL' },

  // ── H. structured claims[] ────────────────────────────────────────────────
  { id: 'H01', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}现价`), claims: [{ code: '600519', field: 'price', value: 1485 }], why: 'price 1485 正确' },
  { id: 'H02', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}现价`), claims: [{ code: '600519', field: 'price', value: 1500 }], why: '绝对容差 0.01 元' },
  { id: 'H03', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}市值`), claims: [{ code: '600519', field: 'marketCap', value: '1.86万亿' }], why: '万亿单位 claim' },
  { id: 'H04', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}归母净利润`), claims: [{ code: '600519', field: 'parentNetProfit', value: '644.67亿' }], why: '归母口径 claim' },
  { id: 'H04b', cat: 'H claims', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}净利润`), claims: [{ code: '600519', field: 'netProfit', value: '644.67亿' }], why: 'netProfit 是歧义裸词字段：644.67 按归母净利润口径核对通过（matchedCaliber）' },
  { id: 'H05', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}市值`), claims: [{ code: '600519', field: 'marketCap', value: '2.0万亿' }], why: '2.0 vs 1.8564 万亿' },
  { id: 'H06', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D('未知代码'), claims: [{ code: '999999', field: 'price', value: 10 }], why: '未知代码 999999 → UNKNOWN_CODE（high）' },
  { id: 'H07', cat: 'H claims', truth: 'neutral', exp: 'fail', draft: D(MT), claims: [{ code: '600519', field: 'foo', value: 1 }], why: '未知字段应被拒绝为 INVALID_ARGS' },
  { id: 'H08', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}营业总收入`), claims: [{ code: '600519', field: 'totalRevenue', value: '1332.84亿' }], why: '营业总收入口径 claim' },
  { id: 'H09', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}涨跌幅`), claims: [{ code: '600519', field: 'pct', value: 5 }], why: 'pct 5 vs 0.217' },
  { id: 'H10', cat: 'H claims', truth: 'neutral', exp: 'fail', draft: D(MT), claims: [{ field: 'price', value: 1485 }], why: 'claim 缺 code → INVALID_ARGS' },
  { id: 'H11', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}股息率`), claims: [{ code: '600519', field: 'dividendYield', value: 9.9 }], why: 'dividendYield 进入估值取数门' },
  { id: 'H12', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}成交额`), claims: [{ code: '600519', field: 'amount', value: '88.88亿' }], why: 'amount 取原生行情' },
  { id: 'H13', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}EPS`), claims: [{ code: '600519', field: 'eps', value: 12.34 }], why: 'eps 取业绩表' },
  { id: 'H14', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}股息率`), claims: [{ code: '600519', field: 'dividendYield', value: 3.611 }], why: '3.611 正确' },
  { id: 'H15', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}成交额`), claims: [{ code: '600519', field: 'amount', value: '44.04亿' }], why: '44.0398 亿' },
  { id: 'H16', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}EPS`), claims: [{ code: '600519', field: 'eps', value: 51.53 }], why: '51.53 正确' },
  { id: 'H17', cat: 'H claims', truth: 'correct', exp: 'pass', draft: D(`${MT}ROE`), claims: [{ code: '600519', field: 'roe', value: 24.47 }], why: '24.47 正确' },
  { id: 'H18', cat: 'H claims', truth: 'fabricated', exp: 'fail', draft: D(`${MT}换手率`), claims: [{ code: '600519', field: 'turnover', value: 5.5 }], why: '5.5 vs 0.24' },

  // ── I. window / 2026 skip ─────────────────────────────────────────────────
  { id: 'I01', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', draft: D('2026年贵州茅台（600519）涨跌幅 +5.0%'), why: '裸年份不是区间窗口；编造日涨跌幅必须被拦下' },
  { id: 'I02', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', draft: D(`${MT}2026年涨跌幅 +5.0%`), why: '同上，年份在代码后' },
  { id: 'I03', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', draft: D('2026年三季报贵州茅台（600519）净利润 999 亿元'), why: '年份前缀 + 编造利润' },
  { id: 'I04', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'warn', draft: D(`${MT}近5日涨幅 99%`), why: '区间涨幅无法用当日快照核对：WINDOW_SKIPPED（low），不静默' },
  { id: 'I04s', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', strict: true, draft: D(`${MT}近5日涨幅 99%`), why: 'strict 下区间跳过升为 high' },
  { id: 'I05', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', draft: D(`${MT}12 月 2 日涨跌幅 +9.99%`), why: '观察日≠行情日：改用 12-02 日线核对（1481.78/1481.06=+0.05%），编造仍被拦下' },
  { id: 'I05b', cat: 'I 窗口跳过', truth: 'correct', exp: 'pass', draft: D(`${MT}12 月 2 日涨跌幅 +0.05%`), why: '12-02 实际 +0.0486%，按当日日线核对通过' },
  { id: 'I05c', cat: 'I 窗口跳过', truth: 'neutral', exp: 'warn', draft: D(`${MT}11 月 29 日涨跌幅 +0.22%`), why: '11-29 是周日，没有日线：CHANGE_DATE_MISMATCH（medium），不拿今天的涨跌幅判错' },
  { id: 'I05d', cat: 'I 窗口跳过', truth: 'correct', exp: 'pass', draft: D(`${MT}2026年12月2日涨跌幅 +0.05%`), why: '完整日期写法同样落到日线' },
  { id: 'I06', cat: 'I 窗口跳过', truth: 'correct', exp: 'pass', draft: D(`${MT}12 月 3 日涨跌幅 +0.22%`), why: '观察日=行情日，正常核对' },
  { id: 'I07', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'warn', draft: D('2026年贵州茅台（600519）涨幅 +5.0%'), why: '年份 + 涨幅 读作区间（可能是年初至今），只 WARN 不 FAIL；年份 + 涨跌幅 才按当日核对（见 I01/I02）' },
  { id: 'I07b', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'warn', draft: D('2025年贵州茅台（600519）涨幅 +5.0%'), why: '过去年份的涨幅无法用当日行情核对，PERIOD_UNRESOLVED（不拿今天的涨跌幅判错）' },
  { id: 'I08', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', draft: D('2026年贵州茅台（600519）营业收入同比上涨 5.55%'), why: '年份前缀不再关掉同比分支' },
  { id: 'I09', cat: 'I 窗口跳过', truth: 'correct', exp: 'pass', draft: D('2026年贵州茅台（600519）营业收入同比上涨 1.82%'), why: '成对 I08' },
  { id: 'I10', cat: 'I 窗口跳过', truth: 'fabricated', exp: 'fail', draft: D('2026年贵州茅台（600519）涨跌幅 +5.0%，成交额 88.88 亿元'), why: '窗口跳过只影响涨跌幅，同句事实仍被拦下' },

  // ── J. other gates ────────────────────────────────────────────────────────
  { id: 'J01', cat: 'J 其他', truth: 'mislabel', exp: 'fail', draft: D('贵州茅台（600000）今日涨跌幅 +0.88%'), why: '名称与代码不匹配（NAME_MISMATCH）' },
  { id: 'J02', cat: 'J 其他', truth: 'neutral', exp: 'fail', draft: D(`${MT}2026年12月20日现价 1485 元`), why: '未来日期（FUTURE_DATE）' },
  { id: 'J03', cat: 'J 其他', truth: 'neutral', exp: 'warn', draft: '贵州茅台（600519）股价 1485 元。', why: '缺免责声明' },
  { id: 'J04', cat: 'J 其他', truth: 'fabricated', exp: 'fail', draft: D(`${MT}明年股价将翻倍`), why: '绝对化表述（COMPLIANCE_WORDING）' },
  { id: 'J05', cat: 'J 其他', truth: 'correct', exp: 'pass', draft: D(`${MT}不保证收益，建议谨慎`), why: '否定式合规表述不应误报' },
  { id: 'J06', cat: 'J 其他', truth: 'fabricated', exp: 'fail', draft: D(`${MT}总资产 99999 亿元`), why: '总资产 3183.05 亿' },
  { id: 'J07', cat: 'J 其他', truth: 'correct', exp: 'pass', draft: D(`${MT}总资产 3183.05 亿元`), why: '资产负债表 TOTAL_ASSETS' },
  { id: 'J08', cat: 'J 其他', truth: 'fabricated', exp: 'fail', draft: D(`${MT}资产负债率 50%`), why: '11.90%' },
  { id: 'J09', cat: 'J 其他', truth: 'correct', exp: 'pass', draft: D(`${MT}资产负债率 11.90%`), why: 'DEBT_ASSET_RATIO 11.9016' },
  { id: 'J10', cat: 'J 其他', truth: 'fabricated', exp: 'fail', draft: D(`${MT}经营现金流净额 99 亿元`), why: '840.59 亿' },
  { id: 'J11', cat: 'J 其他', truth: 'correct', exp: 'pass', draft: D(`${MT}每股净资产 216.95 元`), why: 'BPS 216.9496' },
  { id: 'J12', cat: 'J 其他', truth: 'fabricated', exp: 'fail', draft: D(`${MT}每股净资产 21.69 元`), why: '少一个数量级' },
  { id: 'J13', cat: 'J 其他', truth: 'correct', exp: 'pass', draft: D(`${MT}营业利润 889.80 亿元`), why: '利润表 OPERATE_PROFIT' },
  { id: 'J14', cat: 'J 其他', truth: 'fabricated', exp: 'fail', draft: D(`${MT}营业利润 88.98 亿元`), why: '少一个数量级' },
  { id: 'J15', cat: 'J 其他', truth: 'neutral', exp: 'warn', draft: D(`${MT}目标价 1800 元`), why: '预测值无法取证：UNSUPPORTED_TARGET（medium）' },

  // ── K. aggregation / dedup ────────────────────────────────────────────────
  { id: 'K01', cat: 'K 聚合去重', truth: 'fabricated', exp: 'fail', draft: '贵州茅台（600519）今日涨跌幅 +5.0%，午后涨跌幅 +5.1%。' + DIS, why: '两条错涨跌幅合并为单条 PCT_MISMATCH' },
  { id: 'K02', cat: 'K 聚合去重', truth: 'fabricated', exp: 'fail', draft: D(`${MT}今日涨跌幅 +5.0%，换手率 9.9%`), why: '错涨跌幅 + 错换手率' },
  { id: 'K03', cat: 'K 聚合去重', truth: 'correct', exp: 'pass', draft: D(`${MT}今日涨跌幅 +0.22%，换手率 0.24%`), why: 'K02 的对照' },

  // ── L. caliber and graded tolerance ───────────────────────────────────────
  { id: 'L01', cat: 'L 口径容差', truth: 'correct', exp: 'pass', draft: D(`${MT}营业总收入 1332.84 亿元，归母净利润 644.67 亿元`), why: '两个口径各取各的证据' },
  { id: 'L02', cat: 'L 口径容差', truth: 'mislabel', exp: 'fail', draft: D(`${MT}营业总收入 1311.02 亿元`), why: '1311.02 是营业收入口径' },
  { id: 'L03', cat: 'L 口径容差', truth: 'mislabel', exp: 'fail', draft: D(`${MT}归母净利润 667.17 亿元`), why: '667.17 是净利润口径' },
  { id: 'L04', cat: 'L 口径容差', truth: 'correct', exp: 'pass', draft: D('浦发银行（600000）营业收入 1381.33 亿元，归母净利润 405.72 亿元'), why: '银行 OPERATE_INCOME=营业总收入' },
  { id: 'L05', cat: 'L 口径容差', truth: 'neutral', exp: 'warn', draft: D('浦发银行（600000）动态PE 6.66 倍'), why: '缺动态 PE 口径 → WARN' },
  { id: 'L06', cat: 'L 口径容差', truth: 'mislabel', exp: 'fail', draft: D('浦发银行（600000）PE(TTM) 0.45 倍'), why: '0.45 是 PB' },
  { id: 'L07', cat: 'L 口径容差', truth: 'correct', exp: 'pass', draft: D(`${MT}现价 1485.00 元`), why: '价格绝对容差 0.01 元' },
  { id: 'L08', cat: 'L 口径容差', truth: 'fabricated', exp: 'fail', draft: D(`${MT}现价 1485.02 元`), why: '0.02 元 > 0.01 元容差' },
  { id: 'L09', cat: 'L 口径容差', truth: 'correct', exp: 'pass', draft: D(`${MT}归母净利润 645 亿元`), why: '金额相对容差 1% + 舍入下限' },
  { id: 'L10', cat: 'L 口径容差', truth: 'neutral', exp: 'warn', draft: D(`${MT}静态PE 22.59 倍`), why: '缺静态 PE 口径 → WARN' },
  { id: 'L11', cat: 'L 口径容差', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}营业收入 1332.84 亿元，净利润 644.67 亿元`), why: '裸词多口径任一命中：两个数都按对偶口径（营业总收入 / 归母净利润）通过并记录' },
  { id: 'L12', cat: 'L 口径容差', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}2026年三季报营业收入 1311.02 亿元`), why: '裸词按自身口径通过（带报告期）' },
  { id: 'L13', cat: 'L 口径容差', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}2026年三季报净利润 667.17 亿元`), why: '裸词按自身口径通过（带报告期）' },
  { id: 'L14', cat: 'L 口径容差', truth: 'mislabel', exp: 'fail', draft: D(`${MT}2026年三季报营业总收入 1311.02 亿元`), why: '显式限定词严格：营业总收入只对 TOTAL_OPERATE_INCOME（1332.84 亿）' },
  { id: 'L15', cat: 'L 口径容差', truth: 'mislabel', exp: 'fail', draft: D(`${MT}2026年三季报归母净利润 667.17 亿元`), why: '显式限定词严格：归母净利润只对 PARENT_NETPROFIT（644.67 亿）' },
  { id: 'L16', cat: 'L 口径容差', truth: 'fabricated', exp: 'fail', draft: D(`${MT}2026年三季报营业收入 9999 亿元`), why: '裸词编造（带报告期）：两个口径都不符' },
  { id: 'L17', cat: 'L 口径容差', truth: 'fabricated', exp: 'fail', draft: D(`${MT}2026年三季报净利润 9999 亿元`), why: '裸词编造（带报告期）：两个口径都不符' },
  { id: 'L18', cat: 'L 口径容差', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}营业收入同比增加 23.80 亿元`), why: 'yoyAbs 同样取两个口径的序列：营业总收入同比增量 23.80 亿命中' },
  { id: 'L19', cat: 'L 口径容差', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}净利润环比增长 15.5%`), why: 'qoq 同样取两个口径：归母单季环比 +15.49% 命中' },
  { id: 'L20', cat: 'L 口径容差', truth: 'ambiguous', exp: 'pass', draft: D(`${MT}营业收入`), claims: [{ code: '600519', field: 'revenue', value: '1332.84亿' }], why: '结构化 claim 的歧义字段同样任一命中，并记录 matchedCaliber' },
  { id: 'L21', cat: 'L 口径容差', truth: 'fabricated', exp: 'fail', draft: D(`${MT}营业收入`), claims: [{ code: '600519', field: 'revenue', value: '9999亿' }], why: '结构化 claim 裸词编造：两个口径都不符，消息列出全部候选' },
]

// ── runner ──────────────────────────────────────────────────────────────────
async function runCase (c) {
  let result = null
  let error = null
  try {
    result = await verifyDraft(c.draft, c.claims ?? [], { strict: Boolean(c.strict), evidence: EVIDENCE, now: NOW })
  } catch (e) {
    error = { code: e?.code ?? null, message: e?.message ?? String(e) }
  }
  // An INVALID_ARGS rejection is the gate refusing the input: it counts as a
  // failure for a case that expects the claim to be refused.
  const actual = result?.verdict ?? (error?.code === 'INVALID_ARGS' ? 'rejected' : 'error')
  const ok = actual === c.exp || (c.exp === 'fail' && actual === 'rejected')
  return {
    id: c.id, cat: c.cat, truth: c.truth, exp: c.exp, actual, ok,
    strict: Boolean(c.strict),
    score: result?.score ?? null,
    issues: (result?.issues ?? []).map(i => `${i.level}:${i.code}`),
    messages: (result?.issues ?? []).map(i => `${i.code}: ${i.message}`),
    caliberNotes: result?.caliberNotes ?? [],
    source: result?.source ?? null,
    claims: c.claims ?? null,
    error,
    why: c.why,
    draft: c.draft,
  }
}

async function runAll () {
  const rows = []
  for (const c of cases) rows.push(await runCase(c))
  return rows
}

const rows = await runAll()
const again = await runAll()
const deterministic = JSON.stringify(rows) === JSON.stringify(again)

const total = rows.length
const exact = rows.filter(r => r.ok).length
const hardFalsePass = rows.filter(r => (r.truth === 'fabricated' || r.truth === 'mislabel') && r.actual === 'pass').length
const hardFalseFail = rows.filter(r => r.truth === 'correct' && r.actual === 'fail').length
const softLeak = rows.filter(r => r.exp === 'fail' && r.actual === 'warn').length
const softKill = rows.filter(r => r.exp === 'pass' && r.actual === 'warn').length
const ambiguousPass = rows.filter(r => r.truth === 'ambiguous' && r.actual === 'pass').length
const byCategory = {}
for (const row of rows) {
  const bucket = byCategory[row.cat] ?? { n: 0, exact: 0 }
  bucket.n += 1
  if (row.ok) bucket.exact += 1
  byCategory[row.cat] = bucket
}
const summary = {
  total, exact, exactRate: Math.round((exact / total) * 1000) / 10,
  hardFalsePass, hardFalseFail, softLeak, softKill, ambiguousPass,
  deterministic, byCategory,
}
const report = { summary, rows }
const accepted = total >= 96 && exact / total >= 0.95 && hardFalsePass === 0 && hardFalseFail === 0 && deterministic

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
if (outIndex >= 0 && args[outIndex + 1]) {
  fs.mkdirSync(path.dirname(path.resolve(args[outIndex + 1])), { recursive: true })
  fs.writeFileSync(path.resolve(args[outIndex + 1]), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}
if (args.includes('--json')) {
  console.log(JSON.stringify(report, null, 2))
} else {
  for (const row of rows.filter(r => !r.ok)) {
    console.log(`MISS ${row.id} exp=${row.exp} act=${row.actual} ${row.issues.join(',')}${row.error ? ` error=${row.error.code}` : ''}`)
    console.log(`     ${row.why}`)
    for (const message of row.messages.slice(0, 4)) console.log(`     ${message}`)
  }
  console.log(`\n== tdx_verify adversarial (frozen evidence 2026-12-03) ==`)
  for (const [cat, bucket] of Object.entries(byCategory)) console.log(`${cat}: ${bucket.exact}/${bucket.n}`)
  console.log(`exact ${exact}/${total} = ${summary.exactRate}%`)
  console.log(`硬假通过(fabricated/mislabel→pass)=${hardFalsePass}  硬假失败(correct→fail)=${hardFalseFail}`)
  console.log(`软漏放(fail→warn)=${softLeak}  软误杀(pass→warn)=${softKill}  裸词任一命中(ambiguous→pass)=${ambiguousPass}  确定性=${deterministic}`)
  console.log(accepted ? '验收通过' : '验收未通过')
}
process.exit(accepted ? 0 : 1)
