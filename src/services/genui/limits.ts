import { GENUI_LIMITS } from '@genui-limits'
import { GENUI_MAX_CODE } from '../../../shared/genui-limits.js'

// GenUI 库默认把 code/svg/visual HTML 限制在 12000 字符；复杂的自包含动画很容易超限，
// 且超限节点会被丢弃，只剩该节点时整段围栏回退成代码块。启动时放宽到与提示词一致的上限。
GENUI_LIMITS.maxCode = GENUI_MAX_CODE
