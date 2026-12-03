import { doctorTool } from './doctor.js'
import { marketTool } from './market.js'
import { quoteTool } from './quote.js'
import { klineTool } from './kline.js'
import { financeTool } from './finance.js'
import { screenTool } from './screen.js'
import { rangeTool } from './range.js'
import { analyzeTool } from './analyze.js'
import { blockTool } from './block.js'
import { uiTool } from './ui.js'
import { researchTool } from './research.js'
import { verifyTool } from './verify.js'
import { chartTool } from './chart.js'

export const tools = [
  doctorTool,
  marketTool,
  quoteTool,
  klineTool,
  financeTool,
  screenTool,
  rangeTool,
  analyzeTool,
  blockTool,
  uiTool,
  researchTool,
  verifyTool,
  chartTool,
]

export const toolNames = tools.map(t => t.name)
