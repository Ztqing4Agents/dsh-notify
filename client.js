window.__ModuleLoader__.load({
	id: "@ztqing4agents/dsh-notify",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
var __defProp=Object.defineProperty;var __getOwnPropDesc=Object.getOwnPropertyDescriptor;var __getOwnPropNames=Object.getOwnPropertyNames;var __hasOwnProp=Object.prototype.hasOwnProperty;var __export=(target,all)=>{for(var name in all)__defProp(target,name,{get:all[name],enumerable:!0})},__copyProps=(to,from,except,desc)=>{if(from&&typeof from=="object"||typeof from=="function")for(let key of __getOwnPropNames(from))!__hasOwnProp.call(to,key)&&key!==except&&__defProp(to,key,{get:()=>from[key],enumerable:!(desc=__getOwnPropDesc(from,key))||desc.enumerable});return to};var __toCommonJS=mod=>__copyProps(__defProp({},"__esModule",{value:!0}),mod);var index_exports={};__export(index_exports,{apply:()=>apply,inject:()=>inject});module.exports=__toCommonJS(index_exports);var REAL_TIMERS={setTimeout(fn,ms){return globalThis.setTimeout(fn,ms)},clearTimeout(handle){globalThis.clearTimeout(handle)}};function guardRequest(timeoutMs,external,timers=REAL_TIMERS){let controller=new AbortController,timedOut=!1,aborted=!1,onExternal=()=>{aborted=!0,controller.abort()};external!==void 0&&(external.aborted?onExternal():external.addEventListener("abort",onExternal,{once:!0}));let handle=null;timeoutMs>0&&controller.signal.aborted===!1&&(handle=timers.setTimeout(()=>{handle=null,timedOut=!0,controller.abort()},timeoutMs));let disposed=!1;return{signal:controller.signal,didTimeout:()=>timedOut,wasAborted:()=>aborted,dispose(){disposed||(disposed=!0,handle!==null&&(timers.clearTimeout(handle),handle=null),external!==void 0&&external.removeEventListener("abort",onExternal))}}}function sleep(ms,signal,timers=REAL_TIMERS){return new Promise(resolve=>{if(signal?.aborted===!0){resolve();return}let handle=null,finish=()=>{handle!==null&&(timers.clearTimeout(handle),handle=null),signal?.removeEventListener("abort",finish),resolve()};handle=timers.setTimeout(finish,ms),signal?.addEventListener("abort",finish,{once:!0})})}var API_BASE="/api/dsh-notify",LONG_POLL_SECONDS=25,LONG_POLL_TIMEOUT_MS=35e3,REQUEST_TIMEOUT_MS=15e3,ApiError=class extends Error{code;status;constructor(code,message,status){super(message),this.name="ApiError",this.code=code,this.status=status}};function resolveFetch(options){return options.fetch!==void 0?options.fetch:(input,init)=>globalThis.fetch(input,init)}async function readJson(response){try{let text=await response.text();return text===""?null:JSON.parse(text)}catch{return null}}function toApiError(body,status){if(typeof body=="object"&&body!==null){let envelope=body;if(envelope.error!==void 0&&typeof envelope.error=="object"&&envelope.error!==null){let code=typeof envelope.error.code=="string"?envelope.error.code:`HTTP_${status}`,message=typeof envelope.error.message=="string"?envelope.error.message:`HTTP ${status}`;return new ApiError(code,message,status)}}return new ApiError(`HTTP_${status}`,`HTTP ${status}`,status)}async function requestJson(options,method,path,body,timeoutMs,signal){let base=options.base??API_BASE,timers=options.timers??REAL_TIMERS,guard=guardRequest(timeoutMs,signal,timers),init={method,cache:"no-store",headers:body===void 0?void 0:{"content-type":"application/json"},body:body===void 0?void 0:JSON.stringify(body),signal:guard.signal};body===void 0&&delete init.headers;try{let response=await resolveFetch(options)(`${base}${path}`,init),payload=await readJson(response);if(!response.ok)throw toApiError(payload,response.status);if(payload===null||typeof payload!="object")throw new ApiError("E_BAD_RESPONSE",`unexpected response from ${path}`,response.status);return payload}finally{guard.dispose()}}function createApi(options={}){return{async health(signal){return await requestJson(options,"GET","/health",void 0,options.requestTimeoutMs??REQUEST_TIMEOUT_MS,signal)},async getSettings(signal){return await requestJson(options,"GET","/settings",void 0,options.requestTimeoutMs??REQUEST_TIMEOUT_MS,signal)},async updateSettings(patch){return await requestJson(options,"POST","/settings",patch,options.requestTimeoutMs??REQUEST_TIMEOUT_MS)},async events(after,boot,signal){let query=`after=${String(after)}&boot=${encodeURIComponent(boot)}&timeout=${String(LONG_POLL_SECONDS)}`;return await requestJson(options,"GET",`/events?${query}`,void 0,options.longPollTimeoutMs??LONG_POLL_TIMEOUT_MS,signal)},async reportPresence(report,signal){return await requestJson(options,"POST","/presence",report,options.requestTimeoutMs??REQUEST_TIMEOUT_MS,signal)},async focus(){await requestJson(options,"POST","/focus",{},options.requestTimeoutMs??REQUEST_TIMEOUT_MS)},async triggerTest(trigger){return await requestJson(options,"POST","/test",trigger,options.requestTimeoutMs??REQUEST_TIMEOUT_MS)}}}var en_default={meta:{title:"Native Notifications",description:"Native desktop notifications and macOS menu bar unread badge, click to jump straight to the session."},"notice.approval.title":"Approval requested · {session}","notice.choice.title":"Choice needed · {session}","notice.input.title":"Input needed · {session}","notice.completed.title":"Reply ready · {session}","notice.failed.title":"Task interrupted · {session}","notice.burst.title":"{count} background tasks completed","notice.unknownSession":"Untitled session","settings.page.aria":"Notification settings","settings.card.rules":"Alert rules","settings.banner.permissionDenied":"Notification permission is not granted, so desktop popups cannot appear. Allow DeepSeek Harness to send notifications in System Settings.","settings.banner.unknownHost":"A newer DSH host version was detected, so some events may not be recognized. If something looks wrong, update the plugin or report the issue.","settings.banner.settingsError":"Saving settings failed ({code}); this change did not take effect.","settings.enabled.label":"Desktop notifications","settings.enabled.hint":"When off, no system popup appears; the menu bar is unaffected.","settings.enabled.hintNoMenubar":"When off, no system popup appears.","settings.idle.title":"Remind after foreground idle","settings.idle.hint":"With the window in the foreground and no input for this long, reply-ready notices still appear.","settings.idle.option.0":"Off","settings.idle.option.1":"1 minute","settings.idle.option.3":"3 minutes","settings.idle.option.5":"5 minutes","settings.idle.option.custom":"{minutes} minutes","settings.menubar.label":"Menu bar","settings.menubar.hint":"Show an icon in the menu bar to view unread sessions and open the app.","settings.menubar.leftClick":"Left click","settings.menubar.leftClick.hint":"Right-click and Ctrl+click always open the menu.","settings.menubar.leftClick.openApp":"Open app","settings.menubar.leftClick.openMenu":"Open menu","settings.menubar.showCount":"Show unread count","settings.menubar.showCount.hint":"When off, only the icon is shown.","settings.events.title":"Triggering events","settings.events.hint":"Applies to the enabled channels.","settings.events.approval":"Approval requests","settings.events.question":"Reply or choice needed","settings.events.completed":"Reply ready","settings.events.failed":"Task interrupted","settings.rules.privacy.label":"Privacy mode","settings.rules.privacy.hint":"Hide notification bodies and menu bar session titles.","settings.rules.privacy.hintNoMenubar":"Hide notification bodies and session titles.","settings.rules.subagent.label":"Ignore subagent alerts","settings.rules.subagent.hint":"Subagent events trigger no popup and no unread entry.","settings.rules.subagent.hintNoMenubar":"Subagent events trigger no notification.","settings.muted.title":"Muted sessions","settings.muted.empty":"No muted sessions. Right-click a session in the left list to mute it.","settings.muted.remove":"Unmute","settings.muted.removeAria":"Unmute {session}","settings.muted.clearAll":"Unmute all","settings.muted.summaryNone":"None","settings.muted.summaryCount":"{count} muted","settings.muted.manage":"Manage","settings.muted.collapse":"Hide","settings.muted.summaryDisabled":"Off","settings.muted.summaryDisabledKept":"Off ({count} saved)","settings.muted.toggleLabel":"Enable session muting","settings.muted.rowBadgeTooltip":"Notifications muted","settings.toolbar.developer":"Developer mode","settings.toolbar.developer.hint":"Quick tests and diagnostics.","settings.toolbar.reset":"Restore defaults","settings.toolbar.reset.confirm":"Restore defaults?","settings.test.hint":"Send a test notification using your current rules and channels.","settings.test.menubarOnly":"Desktop notifications are off, so the test result only lands in the menu-bar unread list.","settings.test.approval":"Test: approval","settings.test.completed":"Test: reply ready","settings.test.failed":"Test: task interrupted","settings.test.sent":"Triggered {kind} (seq {seq})","settings.test.none":"No test triggered yet","settings.test.error":"Trigger failed ({code})","settings.summary.desktopOn":"Desktop notifications on","settings.summary.desktopOff":"Desktop notifications off","settings.summary.menubarOn":"Menu bar on","settings.summary.menubarOff":"Menu bar off","settings.summary.join":" · ","settings.diag.permission":"Notification permission","settings.diag.permission.granted":"Granted","settings.diag.permission.denied":"Not authorized","settings.diag.permission.default":"Not requested","settings.diag.permission.unsupported":"Unsupported","settings.diag.connection":"Long-poll connection","settings.diag.phase.idle":"Idle (follower window)","settings.diag.phase.polling":"Polling","settings.diag.phase.connected":"Connected","settings.diag.phase.reconnecting":"Reconnecting","settings.diag.role":"Window role","settings.diag.role.leader":"Leader","settings.diag.role.follower":"Follower","settings.diag.role.stopped":"Stopped","settings.diag.last":"Last delivery","settings.diag.last.none":"Nothing delivered yet","settings.diag.last.shown":"Delivered: {title}","settings.diag.last.suppressed":"Suppressed: {kind} · {reason}","settings.diag.last.privacy":"Summary hidden in privacy mode","settings.diag.menubar":"Menu bar","settings.diag.menubar.unsupported":"Not supported on this platform","settings.diag.menubar.disabled":"Off","settings.diag.menubar.unread":"Running · {count} unread sessions","settings.diag.menubar.idle":"Not running · {count} unread sessions","settings.kind.approval":"Approval request","settings.kind.choice":"Choice request","settings.kind.input":"Input request","settings.kind.completed":"Reply ready","settings.kind.failed":"Task interrupted","settings.kind.unknown":"Other event","settings.reason.disabled":"Desktop notifications are off","settings.reason.kind-off":"Event type is off","settings.reason.muted":"Session is muted","settings.reason.subagent-muted":"Subagent notices are muted","settings.reason.policy-never":"Completed policy is never","settings.reason.policy-other-session-current":"Viewing this session","settings.reason.policy-background-active":"Window is active in the foreground","settings.reason.notification-unavailable":"Notifications unavailable or not permitted","settings.reason.permission-denied":"System notification permission is not granted","settings.reason.unknown":"Unknown reason ({reason})","settings.menu.mute":"Mute this session","settings.menu.unmute":"Unmute this session","settings.menu.muteAria":"Mute session: {title}","settings.menu.unmuteAria":"Unmute session: {title}","settings.menu.noTitle":"Untitled session","menubar.status.none":"No new messages","menubar.status.some":"1 session has new activity","menubar.status.many":"{count} sessions have new activity","menubar.unknownSession":"Untitled session","menubar.item":"{title} · {kind}","menubar.markAll":"Mark all as read","menubar.openApp":"Open DeepSeek Harness","menubar.pause":"Pause desktop popups","menubar.resume":"Resume desktop popups","menubar.pausedSuffix":"desktop popups paused","menubar.kind.approval":"Approval request","menubar.kind.choice":"Choice request","menubar.kind.input":"Input request","menubar.kind.completed":"Reply ready","menubar.kind.failed":"Task interrupted","menubar.testTitle":"Test Notification","settings.test.channelsOff":"All alert channels are off. Turn on desktop notifications or the menu bar first.","settings.rules.allChannelsOff":"All alert channels are off. These rules take effect once a channel is turned back on."};var zh_default={meta:{title:"原生通知",description:"原生桌面通知与 macOS 菜单栏未读提醒，点击直达对应会话。"},"notice.approval.title":"审批请求 · {session}","notice.choice.title":"需要选择 · {session}","notice.input.title":"需要输入 · {session}","notice.completed.title":"回复完成 · {session}","notice.failed.title":"任务中断 · {session}","notice.burst.title":"{count} 个后台任务已完成","notice.unknownSession":"未命名会话","settings.page.aria":"通知设置","settings.card.rules":"提醒规则","settings.banner.permissionDenied":"系统未授予通知权限，桌面弹窗无法显示；请在系统设置中允许 DeepSeek Harness 发送通知。","settings.banner.unknownHost":"检测到较新的 DSH 宿主版本，部分事件可能无法识别；如遇异常请更新插件或反馈问题。","settings.banner.settingsError":"设置保存失败（{code}），本次改动未生效。","settings.enabled.label":"桌面通知","settings.enabled.hint":"关闭后不弹系统通知，不影响菜单栏。","settings.enabled.hintNoMenubar":"关闭后不弹系统通知。","settings.idle.title":"前台闲置后提醒","settings.idle.hint":"窗口在前台无操作超过该时长，仍提醒回复完成。","settings.idle.option.0":"关闭","settings.idle.option.1":"1 分钟","settings.idle.option.3":"3 分钟","settings.idle.option.5":"5 分钟","settings.idle.option.custom":"{minutes} 分钟","settings.menubar.label":"菜单栏","settings.menubar.hint":"常驻图标，可查看未读会话并唤起应用。","settings.menubar.leftClick":"左键点击","settings.menubar.leftClick.hint":"右键与 Ctrl+左键始终展开菜单。","settings.menubar.leftClick.openApp":"唤起应用","settings.menubar.leftClick.openMenu":"展开菜单","settings.menubar.showCount":"显示未读数","settings.menubar.showCount.hint":"关闭后仅显示图标。","settings.events.title":"触发事件","settings.events.hint":"对已开启的通道生效。","settings.events.approval":"审批请求","settings.events.question":"需要回复或选择","settings.events.completed":"回复完成","settings.events.failed":"任务中断","settings.rules.privacy.label":"隐私模式","settings.rules.privacy.hint":"隐藏通知正文与菜单栏会话标题。","settings.rules.privacy.hintNoMenubar":"隐藏通知正文与会话标题。","settings.rules.subagent.label":"忽略子代理提醒","settings.rules.subagent.hint":"子代理事件不弹窗、不计未读。","settings.rules.subagent.hintNoMenubar":"子代理事件不发送通知。","settings.muted.title":"已静音会话","settings.muted.empty":"暂无静音会话，可在左侧会话列表右键静音。","settings.muted.remove":"取消静音","settings.muted.removeAria":"取消静音 {session}","settings.muted.clearAll":"全部取消静音","settings.muted.summaryNone":"未设置","settings.muted.summaryCount":"已静音 {count} 个会话","settings.muted.manage":"管理","settings.muted.collapse":"收起","settings.muted.summaryDisabled":"已关闭","settings.muted.summaryDisabledKept":"已关闭（已保留 {count} 个会话）","settings.muted.toggleLabel":"启用会话静音","settings.muted.rowBadgeTooltip":"已静音通知","settings.toolbar.developer":"开发者模式","settings.toolbar.developer.hint":"一键测试与运行诊断。","settings.toolbar.reset":"恢复默认","settings.toolbar.reset.confirm":"确认恢复默认？","settings.test.hint":"发送一条测试通知，验证当前提醒规则与通道效果。","settings.test.menubarOnly":"桌面通知已关闭，测试结果只写入菜单栏未读。","settings.test.approval":"测试：审批请求","settings.test.completed":"测试：回复完成","settings.test.failed":"测试：任务中断","settings.test.sent":"已触发 {kind}（序号 {seq}）","settings.test.none":"尚未触发测试","settings.test.error":"触发失败（{code}）","settings.summary.desktopOn":"桌面通知已开启","settings.summary.desktopOff":"桌面通知已关闭","settings.summary.menubarOn":"菜单栏已开启","settings.summary.menubarOff":"菜单栏已关闭","settings.summary.join":" · ","settings.diag.permission":"通知权限","settings.diag.permission.granted":"已授权","settings.diag.permission.denied":"未授权","settings.diag.permission.default":"未请求","settings.diag.permission.unsupported":"当前环境不支持","settings.diag.connection":"长轮询连接","settings.diag.phase.idle":"未运行（跟随窗口）","settings.diag.phase.polling":"请求中","settings.diag.phase.connected":"已连接","settings.diag.phase.reconnecting":"重连中","settings.diag.role":"窗口身份","settings.diag.role.leader":"主窗口（Leader）","settings.diag.role.follower":"跟随窗口（Follower）","settings.diag.role.stopped":"已停止","settings.diag.last":"最近一次投递","settings.diag.last.none":"暂无投递记录","settings.diag.last.shown":"已投递：{title}","settings.diag.last.suppressed":"已抑制：{kind} · {reason}","settings.diag.last.privacy":"隐私模式下不显示摘要内容","settings.diag.menubar":"菜单栏","settings.diag.menubar.unsupported":"当前平台不支持","settings.diag.menubar.disabled":"已关闭","settings.diag.menubar.unread":"运行中 · {count} 个未读会话","settings.diag.menubar.idle":"未运行 · {count} 个未读会话","settings.kind.approval":"审批请求","settings.kind.choice":"选择请求","settings.kind.input":"输入请求","settings.kind.completed":"回复完成","settings.kind.failed":"任务中断","settings.kind.unknown":"其他事件","settings.reason.disabled":"桌面通知已关闭","settings.reason.kind-off":"该事件类型已关闭","settings.reason.muted":"该会话已静音","settings.reason.subagent-muted":"子代理通知已静音","settings.reason.policy-never":"完成通知策略为「从不」","settings.reason.policy-other-session-current":"正在查看该会话","settings.reason.policy-background-active":"窗口在前台且未闲置","settings.reason.notification-unavailable":"通知不可用或未授权","settings.reason.permission-denied":"系统通知权限未授权","settings.reason.unknown":"未知原因（{reason}）","settings.menu.mute":"静音此会话","settings.menu.unmute":"取消静音此会话","settings.menu.muteAria":"静音此会话：{title}","settings.menu.unmuteAria":"取消静音此会话：{title}","settings.menu.noTitle":"未命名会话","menubar.status.none":"暂无新消息","menubar.status.some":"1 个会话有新消息","menubar.status.many":"{count} 个会话有新消息","menubar.unknownSession":"未命名会话","menubar.item":"{title} · {kind}","menubar.markAll":"全部标记已读","menubar.openApp":"打开 DeepSeek Harness","menubar.pause":"暂停桌面弹窗","menubar.resume":"恢复桌面弹窗","menubar.pausedSuffix":"弹窗已暂停","menubar.kind.approval":"审批请求","menubar.kind.choice":"选择请求","menubar.kind.input":"输入请求","menubar.kind.completed":"回复完成","menubar.kind.failed":"任务中断","menubar.testTitle":"测试通知","settings.test.channelsOff":"提醒通道均已关闭，请先开启桌面通知或菜单栏。","settings.rules.allChannelsOff":"当前所有提醒通道已关闭，以下规则将在重新开启后生效。"};function flattenCatalogue(raw,prefix=""){let out={};for(let[key,value]of Object.entries(raw)){let full=prefix===""?key:`${prefix}.${key}`;typeof value=="string"?out[full]=value:value!==null&&typeof value=="object"&&!Array.isArray(value)&&Object.assign(out,flattenCatalogue(value,full))}return out}var CATALOGUES={zh:flattenCatalogue(zh_default),en:flattenCatalogue(en_default)},DEFAULT_LOCALE="zh";function normalizeLocale(tag){if(typeof tag!="string"||tag.trim()==="")return null;let lower=tag.trim().toLowerCase();return lower==="zh"||lower.startsWith("zh-")||lower.startsWith("zh_")?"zh":lower==="en"||lower.startsWith("en-")||lower.startsWith("en_")?"en":null}function detectLocale(...candidates){for(let candidate of candidates){let normalized=normalizeLocale(candidate);if(normalized!==null)return normalized}return DEFAULT_LOCALE}function createI18n(locale){let catalogue=CATALOGUES[locale]??CATALOGUES[DEFAULT_LOCALE],fallback=CATALOGUES.en;return(key,params)=>{let template=catalogue[key]??fallback[key]??key;return params===void 0?template:template.replace(/\{([A-Za-z0-9_]+)\}/g,(whole,name)=>{let value=params[name];return value===void 0?whole:String(value)})}}function navigatorLanguage(nav){try{return typeof nav?.language=="string"?nav.language:void 0}catch{return}}var NOTICE_KINDS=["approval","choice","input","completed","failed"],EVENT_SWITCH_KEYS=[...NOTICE_KINDS,"burst"],COMPLETED_POLICIES=["background","other-session","always","never"],MENUBAR_LEFT_CLICK_VALUES=["open-app","open-menu"];var MAX_MUTED_SESSION_IDS=200;function defaultSettings(){return{schemaVersion:1,enabled:!0,events:{approval:!0,choice:!0,input:!0,failed:!0,completed:!0,burst:!0},completedPolicy:"background",idleAwayMinutes:3,keepOnReturn:!1,privacyMode:!1,muteSubagents:!0,muteEnabled:!0,mutedSessionIds:[],menubarEnabled:!0,menubarLeftClick:"open-app",menubarShowCount:!0}}function isRecord(value){return typeof value=="object"&&value!==null&&!Array.isArray(value)}function isNoticeKind(value){return typeof value=="string"&&NOTICE_KINDS.includes(value)}function normalizeSettings(value){if(!isRecord(value)||value.schemaVersion!==1||typeof value.enabled!="boolean"||!isRecord(value.events))return null;let eventsRaw=value.events,events={approval:!1,choice:!1,input:!1,failed:!1,completed:!1,burst:!1};for(let kind of EVENT_SWITCH_KEYS){let flag=eventsRaw[kind];if(typeof flag!="boolean")return null;events[kind]=flag}let policy=value.completedPolicy;if(typeof policy!="string"||!COMPLETED_POLICIES.includes(policy))return null;let idle=value.idleAwayMinutes;if(typeof idle!="number"||!Number.isInteger(idle)||idle<0||idle>60||typeof value.keepOnReturn!="boolean"||typeof value.privacyMode!="boolean"||typeof value.muteSubagents!="boolean"||value.muteEnabled!==void 0&&typeof value.muteEnabled!="boolean")return null;let muteEnabled=value.muteEnabled===void 0?!0:value.muteEnabled;if(value.menubarEnabled!==void 0&&typeof value.menubarEnabled!="boolean")return null;let menubarEnabled=value.menubarEnabled===void 0?!0:value.menubarEnabled,leftClickRaw=value.menubarLeftClick;if(leftClickRaw!==void 0&&(typeof leftClickRaw!="string"||!MENUBAR_LEFT_CLICK_VALUES.includes(leftClickRaw)))return null;let menubarLeftClick=leftClickRaw===void 0?"open-app":leftClickRaw;if(value.menubarShowCount!==void 0&&typeof value.menubarShowCount!="boolean")return null;let menubarShowCount=value.menubarShowCount===void 0?!0:value.menubarShowCount;return!Array.isArray(value.mutedSessionIds)||!value.mutedSessionIds.every(item=>typeof item=="string")?null:{schemaVersion:1,enabled:value.enabled,events,completedPolicy:policy,idleAwayMinutes:idle,keepOnReturn:value.keepOnReturn,privacyMode:value.privacyMode,muteSubagents:value.muteSubagents,muteEnabled,mutedSessionIds:value.mutedSessionIds.slice(0,MAX_MUTED_SESSION_IDS),menubarEnabled,menubarLeftClick,menubarShowCount}}function cloneSettings(settings){return{...settings,events:{...settings.events},mutedSessionIds:[...settings.mutedSessionIds]}}function asShowEvent(raw){if(typeof raw.seq!="number"||typeof raw.time!="number"||typeof raw.key!="string"||raw.key===""||typeof raw.sessionId!="string"||!isNoticeKind(raw.notice)||typeof raw.tag!="string")return null;let detail=typeof raw.detail=="string"?raw.detail:"",sessionTitle=typeof raw.sessionTitle=="string"?raw.sessionTitle:"",meta={};if(isRecord(raw.meta))for(let[k,v]of Object.entries(raw.meta))(typeof v=="string"||typeof v=="number")&&(meta[k]=v);let event={seq:raw.seq,time:raw.time,kind:"show",key:raw.key,sessionId:raw.sessionId,notice:raw.notice,tag:raw.tag,detail,sessionTitle,meta};return raw.subagent===!0&&(event.subagent=!0),typeof raw.parentSession=="string"&&(event.parentSession=raw.parentSession),typeof raw.source=="string"&&(event.source=raw.source),event}function asWithdrawEvent(raw){if(typeof raw.seq!="number"||typeof raw.time!="number"||typeof raw.key!="string"||raw.key===""||typeof raw.sessionId!="string"||typeof raw.tag!="string")return null;let reason=typeof raw.reason=="string"?raw.reason:"settled";return{seq:raw.seq,time:raw.time,kind:"withdraw",key:raw.key,sessionId:raw.sessionId,tag:raw.tag,reason}}function asSettingsEvent(raw){return typeof raw.seq!="number"||typeof raw.time!="number"||!isRecord(raw.settings)?null:{seq:raw.seq,time:raw.time,kind:"settings",settings:raw.settings}}function asFocusEvent(raw){return typeof raw.seq!="number"||typeof raw.time!="number"||typeof raw.sessionId!="string"||raw.sessionId===""?null:{seq:raw.seq,time:raw.time,kind:"focus",sessionId:raw.sessionId}}function asMenubarStatus(value){if(isRecord(value)&&!(typeof value.supported!="boolean"||typeof value.enabled!="boolean"||typeof value.active!="boolean")&&!(typeof value.unreadCount!="number"||!Number.isFinite(value.unreadCount)||value.unreadCount<0))return{supported:value.supported,enabled:value.enabled,active:value.active,unreadCount:value.unreadCount}}function asStreamEvent(value){if(!isRecord(value))return null;let seq=value.seq,time=value.time;return typeof seq!="number"||!Number.isFinite(seq)||seq<=0||typeof time!="number"||!Number.isFinite(time)?null:value.kind==="show"?asShowEvent(value):value.kind==="withdraw"?asWithdrawEvent(value):value.kind==="settings"?asSettingsEvent(value):value.kind==="focus"?asFocusEvent(value):null}function asNameMap(value){let out={};if(!isRecord(value))return out;for(let[id,name]of Object.entries(value))id===""||typeof name!="string"||name.trim()===""||(out[id]=name);return out}function normalizeHealth(value){if(!isRecord(value)||typeof value.bootId!="string"||value.bootId===""||typeof value.seq!="number"||!Number.isFinite(value.seq)||value.seq<0||typeof value.pendingCount!="number"||!Number.isFinite(value.pendingCount)||value.pendingCount<0)return null;let faults=Array.isArray(value.faults)?value.faults.filter(item=>typeof item=="string"):[],hostVersion=typeof value.hostVersion=="string"&&value.hostVersion.trim()!==""?value.hostVersion:null,supportedHosts=Array.isArray(value.supportedHosts)?value.supportedHosts.filter(item=>typeof item=="string"):[],menubar=asMenubarStatus(value.menubar),mutedSessionTitles=asNameMap(value.mutedSessionTitles),mutedSessionWorkspaces=asNameMap(value.mutedSessionWorkspaces);return{ok:value.ok===!0,version:typeof value.version=="string"?value.version:"",platform:typeof value.platform=="string"?value.platform:"",desktop:value.desktop===!0,bootId:value.bootId,seq:value.seq,pendingCount:value.pendingCount,faults,hostVersion,supportedHosts,...menubar!==void 0?{menubar}:{},mutedSessionTitles,mutedSessionWorkspaces}}var VERSION_PATTERN=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;function parseVersion(value){let match=VERSION_PATTERN.exec(value.trim());if(match===null)return null;let major=Number(match[1]),minor=Number(match[2]),patch=Number(match[3]);if(!Number.isFinite(major)||!Number.isFinite(minor)||!Number.isFinite(patch))return null;let pre=match[4]===void 0?[]:match[4].split(".").filter(part=>part!=="");return{core:[major,minor,patch],pre}}function compareIdentifiers(a,b){let aNumeric=/^\d+$/.test(a),bNumeric=/^\d+$/.test(b);return aNumeric&&bNumeric?Number(a)-Number(b):aNumeric?-1:bNumeric?1:a<b?-1:a>b?1:0}function compareVersions(a,b){for(let index=0;index<3;index+=1){let av=a.core[index]??0,bv=b.core[index]??0;if(av!==bv)return av-bv}if(a.pre.length===0&&b.pre.length===0)return 0;if(a.pre.length===0)return 1;if(b.pre.length===0)return-1;let length=Math.min(a.pre.length,b.pre.length);for(let index=0;index<length;index+=1){let order=compareIdentifiers(a.pre[index]??"",b.pre[index]??"");if(order!==0)return order}return a.pre.length-b.pre.length}function isVersionAboveSupported(hostVersion,supportedHosts){if(typeof hostVersion!="string"||hostVersion.trim()==="")return!1;let host=parseVersion(hostVersion);if(host===null)return!1;let highest=null;for(let entry of supportedHosts){if(typeof entry!="string")continue;let parsed=parseVersion(entry);parsed!==null&&(highest===null||compareVersions(parsed,highest)>0)&&(highest=parsed)}return highest===null?!1:compareVersions(host,highest)>0}function normalizeStreamPayload(value){if(!isRecord(value)||typeof value.bootId!="string"||value.bootId===""||typeof value.seq!="number"||!Number.isFinite(value.seq)||value.seq<0||typeof value.pendingCount!="number"||!Number.isFinite(value.pendingCount)||value.pendingCount<0||!Array.isArray(value.events))return null;let events=[];for(let raw of value.events){let event=asStreamEvent(raw);event!==null&&events.push(event)}return{bootId:value.bootId,seq:value.seq,pendingCount:value.pendingCount,events}}var BUS_CHANNEL="dsh-notify-bus";function asBusMessage(value){if(typeof value!="object"||value===null)return null;let record=value;if(record.v!==1||typeof record.windowId!="string"||typeof record.type!="string")return null;let base={v:1,windowId:record.windowId};if(record.type==="notification-shown")return typeof record.key!="string"||typeof record.sessionId!="string"||typeof record.tag!="string"?null:{...base,type:"notification-shown",key:record.key,sessionId:record.sessionId,tag:record.tag};if(record.type==="notification-withdrawn")return typeof record.key!="string"||typeof record.reason!="string"?null:{...base,type:"notification-withdrawn",key:record.key,reason:record.reason};if(record.type==="state"){let role=record.role;if(role!=="leader"&&role!=="follower"||typeof record.bootId!="string"||typeof record.seq!="number"||typeof record.pendingCount!="number"||typeof record.badgeCount!="number"||!Array.isArray(record.activeKeys))return null;let activeKeys=record.activeKeys.filter(item=>typeof item=="string");return{...base,type:"state",role,bootId:record.bootId,seq:record.seq,pendingCount:record.pendingCount,activeKeys,badgeCount:record.badgeCount}}return record.type==="settings"?{...base,type:"settings",settings:record.settings}:null}function resolveChannelCtor(options){if(options.Channel!==void 0)return options.Channel;try{let candidate=globalThis.BroadcastChannel;return candidate===void 0?null:candidate}catch{return null}}function createBus(options={}){let name=options.name??BUS_CHANNEL,windowId=options.windowId??"window",listeners=new Set,channel=null,available=!1,Ctor=resolveChannelCtor(options);if(Ctor!==null)try{channel=new Ctor(name),available=!0,channel.onmessage=event=>{let message=asBusMessage(event.data);if(message!==null)for(let listener of[...listeners])try{listener(message)}catch{}}}catch{channel=null,available=!1}let closed={value:!1};return{get available(){return available},post(message){if(!(closed.value||channel===null))try{channel.postMessage({...message,v:1,windowId})}catch{}},subscribe(listener){return closed.value?()=>{}:(listeners.add(listener),()=>{listeners.delete(listener)})},close(){if(!closed.value&&(closed.value=!0,listeners.clear(),channel!==null)){try{channel.onmessage=null,channel.close()}catch{}channel=null}}}}var LEADER_LOCK="dsh-notify-leader";function resolveLocks(options){if(options.locks!==void 0)return options.locks;try{let nav=globalThis.navigator;return nav?.locks===void 0?null:nav.locks}catch{return null}}function createLeaderElector(options={}){let name=options.name??LEADER_LOCK,controller=new AbortController,role="follower",started=!1,disposed=!1,acquired=!1,release=null,setRole=next=>{role!==next&&(role=next,options.onRole?.(next))},drop=()=>{acquired=!1;let pending=release;if(release=null,pending!==null)try{pending()}catch{}};return{get role(){return role},get started(){return started},start(){if(started||disposed)return;started=!0;let locks=resolveLocks(options);if(locks===null||typeof locks.request!="function"){options.onError?.(new Error("locks-unavailable"));return}let request;try{request=locks.request(name,{mode:"exclusive",signal:controller.signal},()=>disposed?Promise.resolve():(acquired=!0,setRole("leader"),new Promise(resolve=>{release=resolve})))}catch(error){options.onError?.(error);return}Promise.resolve(request).then(()=>{acquired=!1,disposed||(drop(),setRole("follower"))},error=>{acquired=!1,release=null,disposed||(setRole("follower"),options.onError?.(error))})},dispose(){if(!disposed){disposed=!0;try{controller.abort()}catch{}drop(),setRole("follower")}}}}var DEFAULT_BACKOFF_MS=[500,1e3,2e3,5e3],BACKOFF_JITTER_RATIO=.2,MAX_BACKOFF_MS=6e3;function backoffDelay(stepMs,random){let sample=1;try{sample=random()}catch{sample=.5}let clamped=Number.isFinite(sample)?Math.min(1,Math.max(0,sample)):.5,jittered=Math.round(stepMs*(1-BACKOFF_JITTER_RATIO+2*BACKOFF_JITTER_RATIO*clamped));return Math.max(0,Math.min(MAX_BACKOFF_MS,jittered))}function createLongPoll(options){let backoff=options.backoffMs??DEFAULT_BACKOFF_MS,random=options.random??Math.random,controller=new AbortController,started=!1,finished=!1,bootId=null,cursor=0,failures=0,phase="idle",retryWait=null,setPhase=next=>{phase!==next&&(phase=next,options.onPhase?.(next))},reportMalformed=(kind,count)=>{try{options.onMalformed?.(kind,count)}catch{}},statusOf=(boot,seq,pendingCount)=>({bootId:boot,seq,pendingCount}),run=async()=>{for(setPhase("polling");!controller.signal.aborted;)try{if(bootId===null){let health=normalizeHealth(await options.api.health(controller.signal));if(controller.signal.aborted)return;if(health===null)throw reportMalformed("health",1),new Error("malformed-health");bootId=health.bootId,cursor=health.seq,failures=0,setPhase("connected"),options.onBaseline(statusOf(bootId,cursor,health.pendingCount));continue}let raw=await options.api.events(cursor,bootId,controller.signal),payload=normalizeStreamPayload(raw);if(controller.signal.aborted)return;if(payload===null)throw reportMalformed("events",1),new Error("malformed-events");let rawCount=isRecord(raw)&&Array.isArray(raw.events)?raw.events.length:payload.events.length;rawCount>payload.events.length&&reportMalformed("event",rawCount-payload.events.length),failures=0,setPhase("connected");let status=statusOf(payload.bootId,payload.seq,payload.pendingCount);if(payload.bootId!==bootId){bootId=payload.bootId,cursor=payload.seq,options.onBaseline(status);continue}if(payload.seq>cursor){let fresh=payload.events.filter(event=>event.seq>cursor).sort((left,right)=>left.seq-right.seq);if(cursor=payload.seq,fresh.length>0)try{options.onEvents(fresh,status)}catch(error){options.onError?.(error)}options.onStatus(status)}else options.onStatus(status)}catch(error){if(controller.signal.aborted)return;setPhase("reconnecting");let step=backoff[Math.min(failures,backoff.length-1)]??5e3,delay=backoffDelay(step,random);failures+=1;let wait=new AbortController;retryWait=wait;let onAbort=()=>{wait.abort()};controller.signal.aborted?wait.abort():controller.signal.addEventListener("abort",onAbort,{once:!0});try{options.onError?.(error),await sleep(delay,wait.signal,options.timers)}finally{controller.signal.removeEventListener("abort",onAbort),retryWait===wait&&(retryWait=null)}}};return{get running(){return started&&!finished&&!controller.signal.aborted},start(){started||(started=!0,run().then(()=>{finished=!0},error=>{finished=!0,options.onError?.(error)}))},dispose(){controller.signal.aborted||controller.abort()},nudge(){if(finished||controller.signal.aborted)return;let wait=retryWait;wait!==null&&(failures=0,retryWait=null,wait.abort())}}}var ACTIVITY_EVENTS=["pointerdown","keydown","wheel"];function completedAllowed(settings,away,isCurrentSession){switch(settings.completedPolicy){case"never":return!1;case"always":return!0;case"other-session":return!isCurrentSession;case"background":default:return away}}function createAttentionGate(options={}){let now=options.now??(()=>Date.now()),throttleMs=options.throttleMs??1e3,lastActiveAt=now(),listening=!1,attachedTarget=null,doc=null,noteActivity=()=>{let current=now();current-lastActiveAt>=throttleMs&&(lastActiveAt=current)},onActivity=()=>{noteActivity()},resolveDoc=()=>{if(options.document!==void 0)return options.document;try{let ambient=globalThis.document;return ambient===void 0?null:ambient}catch{return null}},resolveTarget=()=>{if(options.target!==void 0)return options.target;try{let ambient=globalThis.window;return ambient===void 0?null:ambient}catch{return null}},hasFocus=()=>{if(doc===null)return!0;try{return doc.hasFocus()}catch{return!0}};return{get listening(){return listening},get lastActiveAt(){return lastActiveAt},start(){if(!listening&&(attachedTarget=resolveTarget(),doc=resolveDoc(),attachedTarget!==null)){listening=!0;for(let type of ACTIVITY_EVENTS)attachedTarget.addEventListener(type,onActivity,{capture:!0,passive:!0})}},dispose(){if(listening){if(listening=!1,attachedTarget!==null)for(let type of ACTIVITY_EVENTS)attachedTarget.removeEventListener(type,onActivity,{capture:!0});attachedTarget=null,doc=null}},noteActivity,isAway:idleMs=>!hasFocus()||idleMs>0&&now()-lastActiveAt>=idleMs,resolveIdleMs:settings=>{let override=options.idleMsOverride?.();if(typeof override=="number"&&Number.isFinite(override)&&override>0)return override;let minutes=settings.idleAwayMinutes;return!Number.isFinite(minutes)||minutes<=0?0:Math.round(minutes*6e4)}}}function suppressionReason(gate,settings,notice,facts){if(!settings.enabled)return"disabled";if(!settings.events[notice])return"kind-off";if(settings.muteEnabled!==!1&&(settings.mutedSessionIds.includes(facts.sessionId)||settings.mutedSessionIds.includes(facts.key)))return"muted";if(facts.subagent===!0&&settings.muteSubagents)return"subagent-muted";if(notice!=="completed"||facts.test===!0)return null;if(settings.completedPolicy==="never")return"policy-never";let idleMs=gate.resolveIdleMs(settings),away=gate.isAway(idleMs),current=facts.currentSessionKey??null,isCurrent=current!==null&&(current===facts.sessionId||current===facts.key);return completedAllowed(settings,away,isCurrent)?null:settings.completedPolicy==="other-session"?"policy-other-session-current":"policy-background-active"}var TEST_SESSION_ID="dsh-notify-test";function ambientWindow(){try{let win=globalThis.window;return win===void 0?void 0:win}catch{return}}function ambientIsWindows(){try{let nav=globalThis.navigator,platform=typeof nav?.platform=="string"?nav.platform:"",agent=typeof nav?.userAgent=="string"?nav.userAgent:"";return/win/i.test(platform)||/windows/i.test(agent)}catch{return!1}}function createClickHandler(options){return{onClick(sessionId){let win=options.window??ambientWindow();try{win?.focus?.()}catch{options.onDiagnostic?.("window-focus-failed")}try{let workspace=options.ctx.uiWorkspace;sessionId!==TEST_SESSION_ID&&workspace!==void 0&&workspace!==null&&workspace.openSession(sessionId)}catch{options.onDiagnostic?.("open-session-failed")}try{if(!(options.shouldRequestFocus!==void 0?options.shouldRequestFocus():ambientIsWindows())||options.requestFocus===void 0)return;Promise.resolve(options.requestFocus()).catch(()=>{options.onDiagnostic?.("focus-request-failed")})}catch{options.onDiagnostic?.("focus-request-failed")}}}}var TITLE_KEYS={approval:"notice.approval.title",choice:"notice.choice.title",input:"notice.input.title",completed:"notice.completed.title",failed:"notice.failed.title"};function isBurstSummary(event){if(event.notice!=="completed")return!1;if(event.source==="burst"||event.key==="summary")return!0;let count=Number(event.meta.summaryCount??0);return Number.isFinite(count)&&count>0}function sessionNameOf(event,t){let title=event.sessionTitle.trim();return title!==""?title:t("notice.unknownSession")}function formatNotice(event,settings,t,options={}){let maxBody=options.maxBodyLength??200,summaryCount=Number(event.meta.summaryCount??0),title;if(isBurstSummary(event)){let count=Number.isFinite(summaryCount)&&summaryCount>0?summaryCount:1;title=t("notice.burst.title",{count})}else{let key=TITLE_KEYS[event.notice];title=t(key,{session:sessionNameOf(event,t)})}let body="";if(!settings.privacyMode){let detail=event.detail.trim();body=detail.length>maxBody?detail.slice(0,maxBody):detail}return{title,body,tag:event.tag,silent:!1,sessionId:event.sessionId,key:event.key}}function ambientNotification(){try{let candidate=globalThis.Notification;return candidate===void 0?void 0:candidate}catch{return}}function createNotifier(options){let active=new Map,ctorOf=options.getNotificationCtor??ambientNotification,diagnose=message=>{options.onDiagnostic?.(message)},closeKey=key=>{let existing=active.get(key);if(existing!==void 0){active.delete(key);try{existing.close()}catch{}}};return{get activeKeys(){return[...active.keys()]},get activeCount(){return active.size},show(formatted){let Ctor=ctorOf();if(Ctor===void 0)return diagnose("notification-unsupported"),null;let permission="default";try{permission=Ctor.permission}catch{permission="default"}if(permission==="denied")return diagnose("notification-denied"),null;let instance;try{instance=new Ctor(formatted.title,{body:formatted.body,tag:formatted.tag,renotify:!0,silent:formatted.silent})}catch{return diagnose("notification-construct-failed"),null}let previous=active.get(formatted.key);if(previous!==void 0&&previous!==instance)try{previous.close()}catch{}active.set(formatted.key,instance);try{instance.onclick=()=>{options.onClick(formatted.sessionId)},instance.onclose=()=>{active.get(formatted.key)===instance&&active.delete(formatted.key)},instance.onerror=()=>{active.get(formatted.key)===instance&&active.delete(formatted.key)}}catch{diagnose("notification-handler-failed")}return instance},close(key){closeKey(key)},closeAll(){for(let key of[...active.keys()])closeKey(key)}}}function testSessionOverride(){try{let value=globalThis.__DSH_NOTIFY_TEST_SESSION__;return typeof value!="string"?void 0:value===""?null:value}catch{return}}function readHostSessionKey(ctx){try{let key=ctx.uiSession?.adapter?.current?.getSnapshot()?.key;return typeof key=="string"&&key!==""?key:null}catch{return null}}function ambientWindow2(){try{return globalThis.window}catch{return}}function ambientDocument(){try{return globalThis.document}catch{return}}function createSessionWatcher(options){let readKey=()=>{if(options.readKey!==void 0)try{return options.readKey()}catch{return null}let override=testSessionOverride();return override!==void 0?override:readHostSessionKey(options.ctx)},documentOf=()=>options.document??ambientDocument(),windowOf=()=>options.window??ambientWindow2(),started=!1,disposed=!1,currentKey=null,subscribed=!1,unsubscribed=!1,lastPresence=null,unsubscribe=null,attachedWindow=null,attachedDocument=null,focusedNow=()=>{let doc=documentOf();if(doc===void 0)return!0;try{return doc.hasFocus()}catch{return!0}},maybeReport=()=>{if(!started||disposed)return;let next={focused:focusedNow(),activeSessionId:currentKey},prev=lastPresence;if(!(prev!==null&&prev.focused===next.focused&&prev.activeSessionId===next.activeSessionId)){lastPresence=next;try{options.reportPresence({windowId:options.windowId,focused:next.focused,activeSessionId:next.activeSessionId}),options.onPresenceReport?.(next)}catch{options.onDiagnostic?.("presence-report-failed")}}},refresh=()=>{if(disposed)return;let nextKey=readKey(),changed=nextKey!==currentKey,first=!started;if(currentKey=nextKey,!first&&changed)try{options.onSessionChange?.(nextKey)}catch{options.onDiagnostic?.("session-change-handler-failed")}maybeReport()},onPresenceSignal=()=>{maybeReport()};return{get currentKey(){return currentKey},get subscribed(){return subscribed},get unsubscribed(){return unsubscribed},get lastPresence(){return lastPresence},start(){if(started||disposed)return;started=!0;try{let observable=options.ctx.uiSession?.adapter?.current;if(observable==null)options.onDiagnostic?.("uiSession-unavailable");else if(typeof observable.subscribe=="function"){let off=observable.subscribe(()=>{refresh()});typeof off=="function"?(unsubscribe=off,subscribed=!0):options.onDiagnostic?.("uiSession-unsubscribe-missing")}else options.onDiagnostic?.("uiSession-subscribe-missing")}catch{options.onDiagnostic?.("uiSession-subscribe-failed")}let win=windowOf();if(win!==void 0){attachedWindow=win;try{win.addEventListener("focus",onPresenceSignal),win.addEventListener("blur",onPresenceSignal)}catch{attachedWindow=null}}let doc=documentOf();if(doc!==void 0){attachedDocument=doc;try{doc.addEventListener("visibilitychange",onPresenceSignal)}catch{attachedDocument=null}}currentKey=readKey(),maybeReport()},refresh,dispose(){if(!disposed){if(disposed=!0,unsubscribe!==null){try{unsubscribe(),unsubscribed=!0}catch{options.onDiagnostic?.("uiSession-unsubscribe-failed")}unsubscribe=null}if(attachedWindow!==null){try{attachedWindow.removeEventListener("focus",onPresenceSignal),attachedWindow.removeEventListener("blur",onPresenceSignal)}catch{}attachedWindow=null}if(attachedDocument!==null){try{attachedDocument.removeEventListener("visibilitychange",onPresenceSignal)}catch{}attachedDocument=null}}}}}var TEST_IDLE_MS_KEY="__DSH_NOTIFY_TEST_IDLE_MS__",TEST_SESSION_KEY="__DSH_NOTIFY_TEST_SESSION__",DEBUG_GLOBAL="__dshNotify",DEBUG_I18N_KEY="__dshNotifyI18n",COMPAT_HINT_UNKNOWN_HOST="unknown-host",COMPAT_MALFORMED_THRESHOLD=3,runtimeHolder={current:null};function ambientNavigator(){try{return globalThis.navigator}catch{return}}function ambientWindow3(){try{return globalThis.window}catch{return}}function ambientCrypto(){try{return globalThis.crypto}catch{return}}function ambientStorage(kind){try{return globalThis[kind]??null}catch{return null}}function storageGet(storage,key){if(storage===null)return null;try{let value=storage.getItem(key);return typeof value=="string"?value:null}catch{return null}}function storageSet(storage,key,value){if(storage===null)return!1;try{return storage.setItem(key,value),!0}catch{return!1}}function resolveWindowId(explicit){if(typeof explicit=="string"&&explicit!=="")return explicit;let storage=ambientStorage("sessionStorage"),cached=storageGet(storage,"dsh-notify.windowId");if(cached!==null&&cached!=="")return cached;let id;try{let uuid=ambientCrypto()?.randomUUID?.();id=typeof uuid=="string"&&uuid!==""?uuid:`w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,10)}`}catch{id=`w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,10)}`}return storageSet(storage,"dsh-notify.windowId",id),id}function hostLocale(ctx){try{let active=ctx.locale?.getLocale?.()?.active;return typeof active=="string"?active:void 0}catch{return}}function globalTestIdleMs(){try{let value=globalThis[TEST_IDLE_MS_KEY];return typeof value=="number"&&Number.isFinite(value)&&value>0?value:void 0}catch{return}}function createAppRuntime(options){let ctx=options.ctx,nav=()=>options.navigator??ambientNavigator(),timers=options.timers,windowId=resolveWindowId(options.windowId),notes=[],note=message=>{notes.length<200&&!notes.includes(message)&&notes.push(message)},disposed=!1,settings=defaultSettings(),role="follower",bootId="",seq=0,pendingCount=0,badgeCount=0,showCount=0,lastNotification=null,lastSuppressed=null,lastEventSeq=0,ready=!1,testIdleOverride=options.testIdleMs??null,longPoll=null,pollPhase="idle",testOutcome=null,settingsError=null,cachedSnapshot=null,hostVersion=null,supportedHosts=[],compatHint=null,malformedEvents=0,menubar=null,mutedSessionTitles={},mutedSessionWorkspaces={},optimisticTitles=new Map,healthRefreshSeq=0,listeners=new Set,localeTag=options.locale??detectLocale(hostLocale(ctx),navigatorLanguage(nav())),t=createI18n(localeTag),notifyListeners=()=>{cachedSnapshot=null;for(let listener of[...listeners])try{listener()}catch{}},api=createApi({fetch:options.fetch,timers}),gate=createAttentionGate({target:options.window,document:options.document,now:options.now,idleMsOverride:()=>testIdleOverride??globalTestIdleMs()??null}),clickHandler=createClickHandler({ctx,window:options.window,onDiagnostic:note,requestFocus:()=>api.focus()}),notifier=createNotifier({getNotificationCtor:options.getNotificationCtor,onClick:sessionId=>{clickHandler.onClick(sessionId)},onDiagnostic:note}),bus=createBus({Channel:options.Channel,windowId}),publishState=()=>{let message={type:"state",role:role==="stopped"?"follower":role,bootId,seq,pendingCount,activeKeys:[...notifier.activeKeys],badgeCount};bus.post(message),notifyListeners()},syncBadgeCount=()=>{badgeCount=Math.max(0,pendingCount)},mergedMutedTitles=()=>{let out={...mutedSessionTitles};for(let[id,title]of optimisticTitles)settings.mutedSessionIds.includes(id)&&(typeof out[id]!="string"||out[id]==="")&&(out[id]=title);return out},setSettings=(next,opts)=>{let prevMuted=new Set(settings.mutedSessionIds),prevMuteEnabled=settings.muteEnabled!==!1;settings=cloneSettings(next);let muted=new Set(settings.mutedSessionIds);for(let id of[...optimisticTitles.keys()])muted.has(id)||optimisticTitles.delete(id);if(syncBadgeCount(),notifyListeners(),opts?.skipHealthRefresh||settings.muteEnabled===!1)return;let reEnabled=prevMuteEnabled===!1&&settings.muteEnabled===!0,missingTitle=settings.mutedSessionIds.some(id=>{if(!reEnabled&&prevMuted.has(id))return!1;let title=mutedSessionTitles[id];return typeof title!="string"||title.trim()===""});(reEnabled||missingTitle)&&refreshHealth()},refreshCompatHint=()=>{compatHint===null&&(malformedEvents<COMPAT_MALFORMED_THRESHOLD||isVersionAboveSupported(hostVersion,supportedHosts)&&(compatHint=COMPAT_HINT_UNKNOWN_HOST,note("unknown-host-compat"),notifyListeners()))},recordMalformed=count=>{malformedEvents+=Math.max(1,count),refreshCompatHint(),cachedSnapshot=null},applyHealthSnapshot=(health,{syncCursor})=>{syncCursor&&(bootId=health.bootId,seq=health.seq),pendingCount=health.pendingCount,hostVersion=health.hostVersion??null,supportedHosts=[...health.supportedHosts??[]],menubar=health.menubar??null,mutedSessionTitles=health.mutedSessionTitles??{},mutedSessionWorkspaces=health.mutedSessionWorkspaces??{},refreshCompatHint(),syncBadgeCount(),publishState()},resetMalformed=()=>{malformedEvents!==0&&(malformedEvents=0,cachedSnapshot=null)},handleShow=(event,status)=>{let currentSessionKey=watcher.currentKey,isTest=event.source==="test",reason=suppressionReason(gate,settings,event.notice,{sessionId:event.sessionId,key:event.key,subagent:event.subagent,currentSessionKey,test:isTest});if(reason!==null){lastNotification=null,lastSuppressed={seq:event.seq,notice:event.notice,reason},notifyListeners();return}let formatted=formatNotice(event,settings,t);if(notifier.show(formatted)===null){let denied=readPermission()==="denied";lastNotification=null,lastSuppressed={seq:event.seq,notice:event.notice,reason:denied?"permission-denied":"notification-unavailable"},denied&&note("notification-denied"),notifyListeners();return}showCount+=1,lastSuppressed=null,lastNotification=formatted,bus.post({type:"notification-shown",key:formatted.key,sessionId:formatted.sessionId,tag:formatted.tag}),pendingCount=status.pendingCount,syncBadgeCount(),publishState()},handleEvent=(event,status)=>{if(lastEventSeq=Math.max(lastEventSeq,event.seq),event.kind==="show")resetMalformed(),handleShow(event,status);else if(event.kind==="withdraw")resetMalformed(),notifier.close(event.key),pendingCount=status.pendingCount,syncBadgeCount(),bus.post({type:"notification-withdrawn",key:event.key,reason:event.reason}),publishState();else if(event.kind==="focus")resetMalformed(),clickHandler.onClick(event.sessionId);else{let next=normalizeSettings(event.settings);if(next===null){note("malformed-settings-event"),recordMalformed(1),notifyListeners();return}resetMalformed(),setSettings(next),bus.post({type:"settings",settings:cloneSettings(next)}),publishState()}},onBaseline=status=>{bootId=status.bootId,seq=status.seq,pendingCount=status.pendingCount,syncBadgeCount(),publishState()},onEvents=(events,status)=>{for(let event of events)handleEvent(event,status);seq=status.seq,pendingCount=status.pendingCount,syncBadgeCount(),publishState()},onStatus=status=>{let changed=seq!==status.seq||pendingCount!==status.pendingCount;seq=status.seq,pendingCount=status.pendingCount,syncBadgeCount(),changed&&notifyListeners()},readPermission=()=>{try{let ctor=options.getNotificationCtor?.()??globalThis.Notification;if(ctor===void 0)return"unsupported";let value=ctor.permission;return value==="granted"||value==="denied"||value==="default"?value:"default"}catch{return"unsupported"}},reportPresence=report=>{api.reportPresence({...report,locale:localeTag}).then(response=>(publishState(),response),error=>{disposed||note(`presence-report-failed:${error instanceof ApiError?error.code:"network"}`)})},watcher=createSessionWatcher({ctx,window:options.window,document:options.document,windowId,reportPresence,onSessionChange:key=>{key!==null&&settings.keepOnReturn===!1&&notifier.activeKeys.includes(key)&&(notifier.close(key),bus.post({type:"notification-withdrawn",key,reason:"local-return"}),publishState())},onDiagnostic:note}),unsubscribeBus=bus.subscribe(message=>{if(!disposed){if(message.type==="state"){if(role==="leader")return;pendingCount=message.pendingCount,bootId=message.bootId,seq=message.seq,syncBadgeCount()}else if(message.type==="notification-withdrawn"){if(role==="leader")return;notifier.activeKeys.includes(message.key)&&notifier.close(message.key)}else if(message.type==="settings"){let next=normalizeSettings(message.settings);next!==null&&setSettings(next)}}}),unsubscribeLocale=null;try{if(typeof ctx.locale?.subscribe=="function"){let off=ctx.locale.subscribe(()=>{if(disposed)return;let next=detectLocale(hostLocale(ctx),navigatorLanguage(nav()));if(next!==localeTag){localeTag=next,t=createI18n(next),notifyListeners();let last=watcher.lastPresence;last!==null&&reportPresence({windowId,focused:last.focused,activeSessionId:last.activeSessionId})}});typeof off=="function"&&(unsubscribeLocale=off)}}catch{unsubscribeLocale=null}let startPolling=()=>{disposed||longPoll!==null||(longPoll=createLongPoll({api,onBaseline,onEvents,onStatus,onError:error=>{disposed||note(`poll-error:${error instanceof ApiError?error.code:error instanceof Error?error.message:"unknown"}`)},onPhase:next=>{pollPhase=next,notifyListeners()},...options.random!==void 0?{random:options.random}:{},onMalformed:(kind,count)=>{disposed||recordMalformed(kind==="event"?count:1)},timers}),longPoll.start())},leader=createLeaderElector({locks:options.navigator===void 0?void 0:options.navigator.locks??null,onRole:next=>{disposed||(role=next,next==="leader"?startPolling():(longPoll?.dispose(),longPoll=null,pollPhase="idle"),publishState())},onError:error=>{note(`leader-error:${error instanceof Error?error.message:"unknown"}`)}}),stateOf=()=>({ready,role,bootId,seq,pendingCount,badgeCount,activeKeys:[...notifier.activeKeys],currentSessionKey:watcher.currentKey,settings:cloneSettings(settings),lastNotification,lastSuppressed,showCount,lastEventSeq,pollPhase,permission:readPermission(),testOutcome,settingsError,locale:localeTag,hostVersion,supportedHosts:[...supportedHosts],compatHint,malformedEvents,menubar,mutedSessionTitles:mergedMutedTitles(),mutedSessionWorkspaces}),getSnapshot=()=>(cachedSnapshot===null&&(cachedSnapshot=stateOf()),cachedSnapshot),diag={state:stateOf,setTestIdleMs(ms){testIdleOverride=typeof ms=="number"&&Number.isFinite(ms)&&ms>0?ms:null},simulateSessionSwitch(key){try{let scope=globalThis;key===null?delete scope[TEST_SESSION_KEY]:scope[TEST_SESSION_KEY]=key}catch{}watcher.refresh()},ctx,get settings(){return cloneSettings(settings)},get ready(){return ready},get notes(){return notes},parts:{leader,notifier,gate,watcher,bus,clickHandler,get longPoll(){return longPoll}}};try{let scope=globalThis;scope[DEBUG_GLOBAL]=diag,scope[DEBUG_I18N_KEY]=(key,params)=>t(key,params)}catch{}gate.start(),watcher.start();let wakeTarget=options.window??ambientWindow3(),onWake=()=>{disposed||longPoll?.nudge()};if(wakeTarget!==void 0)try{wakeTarget.addEventListener("online",onWake),wakeTarget.addEventListener("focus",onWake)}catch{}(async()=>{try{let seq2=++healthRefreshSeq,raw=await api.health();if(disposed||seq2!==healthRefreshSeq)return;let health=normalizeHealth(raw);health!==null?applyHealthSnapshot(health,{syncCursor:!0}):(note("malformed-health"),recordMalformed(1))}catch(error){disposed||note(`health-failed:${error instanceof ApiError?error.code:"network"}`)}try{let loaded=await api.getSettings();if(disposed)return;let normalized=normalizeSettings(loaded);normalized!==null?setSettings(normalized):(note("malformed-settings"),recordMalformed(1))}catch(error){disposed||note(`settings-failed:${error instanceof ApiError?error.code:"network"}`)}disposed||(ready=!0,notifyListeners(),leader.start(),disposed&&leader.dispose())})().catch(error=>{note(`handshake-failed:${error instanceof Error?error.message:"unknown"}`)});let refreshHealth=async()=>{try{let seq2=++healthRefreshSeq,raw=await api.health();if(disposed||seq2!==healthRefreshSeq)return;let health=normalizeHealth(raw);if(health===null){note("malformed-health");return}applyHealthSnapshot(health,{syncCursor:!1})}catch(error){disposed||note(`health-refresh-failed:${error instanceof ApiError?error.code:"network"}`)}};return{diag,refreshHealth,rememberSessionTitle(sessionId,title){let trimmed=title.trim();trimmed!==""&&(optimisticTitles.set(sessionId,trimmed),notifyListeners())},openSession(sessionId){if(!(typeof sessionId!="string"||sessionId.trim()===""))try{let workspace=ctx.uiWorkspace;workspace?.openSession(sessionId)}catch{}},async refreshSettings(){try{let loaded=await api.getSettings();if(disposed)return;let normalized=normalizeSettings(loaded);normalized!==null&&setSettings(normalized)}catch(error){note(`settings-failed:${error instanceof ApiError?error.code:"network"}`)}},async updateSettings(patch){try{let saved=await api.updateSettings(patch);if(disposed)return!1;let normalized=normalizeSettings(saved);return normalized===null?(settingsError="malformed-settings",note("malformed-settings-response"),notifyListeners(),!1):(settingsError=null,setSettings(normalized,{skipHealthRefresh:!0}),bus.post({type:"settings",settings:cloneSettings(normalized)}),publishState(),refreshHealth(),!0)}catch(error){let code=error instanceof ApiError?error.code:"network";return settingsError=code,note(`settings-write-failed:${code}`),notifyListeners(),!1}},async triggerTest(kind){try{let response=await api.triggerTest({kind});return disposed?null:(testOutcome={kind,ok:!0,seq:response.seq},notifyListeners(),refreshHealth(),response)}catch(error){let code=error instanceof ApiError?error.code:"network";return testOutcome={kind,ok:!1,error:code},note(`test-trigger-failed:${code}`),notifyListeners(),null}},getSnapshot,get translate(){return t},subscribe(listener){return listeners.add(listener),()=>{listeners.delete(listener)}},dispose(){if(!disposed){if(disposed=!0,role="stopped",unsubscribeLocale?.(),unsubscribeLocale=null,wakeTarget!==void 0)try{wakeTarget.removeEventListener("online",onWake),wakeTarget.removeEventListener("focus",onWake)}catch{}longPoll?.dispose(),longPoll=null,leader.dispose(),unsubscribeBus(),notifyListeners(),bus.close(),watcher.dispose(),gate.dispose(),notifier.closeAll();try{let scope=globalThis;scope[DEBUG_GLOBAL]===diag&&delete scope[DEBUG_GLOBAL],scope[DEBUG_I18N_KEY]!==void 0&&delete scope[DEBUG_I18N_KEY]}catch{}}}}}var settings_default=`/* Notifications configuration in the plugin detail's Settings tab (dsh-notify).
 * Every colour references a host --dsw-* token; no colour literal exists in this file.
 * The panel uses the host's own surface and label tokens, so the host's dark palette
 * (body[data-ds-dark-theme]) switches every surface and foreground automatically.
 * All classes are ntf_*. The layout mirrors the host's "included components" cards:
 * bordered cards, one screen, no tabs.
 */

.ntf_active {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 820px;
  min-width: 0;
  padding: 0;
  border: none;
  background: var(--dsw-alias-bg-base);
  box-sizing: border-box;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
}

.ntf_summary {
  display: inline-block;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

/* ------------------------------------------------------------------ anomaly banners */

.ntf_banners {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.ntf_banner {
  margin: 0;
  padding: 8px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-card-fill);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.ntf_bannerError {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}

/* ------------------------------------------------------------------ cards */

.ntf_card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 4px 16px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: transparent;
  box-sizing: border-box;
}

.ntf_cardTitle {
  margin: 0;
  padding: 10px 0 6px;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  font-weight: 600;
}

.ntf_cardBody {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.ntf_row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding: 8px 0;
}

/* The primary entry of a card (the head switch of an expanding card, the developer
 * switch): same 14px / 600 tier as a card title, with roomier vertical padding. */
.ntf_rowPrimary {
  padding: 10px 0;
}

/* A hairline between consecutive blocks of one card. The event grid stays joined to its
 * head and the muted list draws its own per-row hairlines instead. */
.ntf_cardBody > * + *:not(.ntf_eventGrid):not(.ntf_mutedPanel) {
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}

.ntf_rowText {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}

.ntf_label {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  overflow-wrap: anywhere;
}

/* Card-level entry label: one tier above the regular sub-option label. */
.ntf_labelPrimary {
  font-size: 14px;
  line-height: 22px;
  font-weight: 600;
}

.ntf_hint {
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.ntf_control {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

/* ------------------------------------------------------------------ event grid */

.ntf_gridHead {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 8px 0 4px;
}

.ntf_eventGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 12px;
  min-width: 0;
  padding: 4px 0 10px;
}

.ntf_eventCell {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-card-fill);
}

.ntf_eventLabelButton {
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.ntf_eventLabelButton:hover {
  text-decoration: underline;
}

.ntf_eventLabelButton:focus-visible {
  outline: 1px solid var(--dsw-alias-border-l2);
  outline-offset: 2px;
}

.ntf_channelNote {
  margin: 0;
  padding: 8px 0 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

/* ------------------------------------------------------------------ muted sessions */

.ntf_mutedHead {
  min-height: 48px;
  box-sizing: border-box;
}

.ntf_mutedPanel {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.ntf_mutedList {
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-height: 220px;
  overflow-y: auto;
  padding-bottom: 4px;
}

.ntf_mutedItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  padding: 6px 0;
}

.ntf_mutedItem + .ntf_mutedItem {
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}

.ntf_mutedFooter {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  padding: 6px 0 4px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}

.ntf_mutedMeta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 160px;
  min-width: 0;
}

.ntf_mutedOpen {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 160px;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.ntf_mutedOpen:hover .ntf_mutedId,
.ntf_mutedOpen:focus-visible .ntf_mutedId {
  color: var(--dsw-alias-label-primary);
}

.ntf_mutedId {
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.ntf_mutedWorkspace {
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
  overflow-wrap: anywhere;
}

.ntf_mutedEmpty {
  padding: 6px 0 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 20px;
}

/* ------------------------------------------------------------------ footer */

.ntf_footer {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  padding: 2px 4px;
}

/* ------------------------------------------------------------------ developer panel */

.ntf_devPanel {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 8px 0 6px;
  box-sizing: border-box;
}

.ntf_actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  padding: 6px 0 4px;
}

.ntf_status {
  min-width: 0;
  padding-bottom: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.ntf_statusOk {
  color: var(--dsw-alias-state-success-primary);
}

.ntf_statusError {
  color: var(--dsw-alias-state-error-primary);
}

.ntf_diag {
  display: flex;
  flex-direction: column;
  margin: 0;
  min-width: 0;
  padding-top: 4px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}

.ntf_diagRow {
  display: grid;
  grid-template-columns: minmax(0, 160px) minmax(0, 1fr);
  align-items: center;
  min-width: 0;
}

.ntf_diagTerm {
  margin: 0;
  padding: 6px 10px 6px 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.ntf_diagValue {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 6px 0;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}

.ntf_diagText {
  min-width: 0;
  overflow-wrap: anywhere;
}

.ntf_dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary);
}

.ntf_dotOk {
  background: var(--dsw-alias-state-success-primary);
}

.ntf_dotError {
  background: var(--dsw-alias-state-error-primary);
}

@media (max-width: 767px) {
  .ntf_active {
    gap: 14px;
  }

  .ntf_eventGrid {
    grid-template-columns: minmax(0, 1fr);
  }

  .ntf_diagRow {
    grid-template-columns: minmax(0, 1fr);
  }

  .ntf_diagTerm {
    padding: 8px 0 0;
  }

  .ntf_diagValue {
    padding: 0 0 6px;
  }
}

/* Session context-menu row (sidebar.workspaces.session.menu.item). The host menu
 * paints its own surface; this row only carries text colour, padding and hover, all
 * from host tokens. */
.ntf_menuItem {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  min-height: 34px;
  padding: 6px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.ntf_menuItem:hover,
.ntf_menuItem:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
}

.ntf_menuItem:focus-visible {
  outline: none;
}

.ntf_menuItemLabel {
  min-width: 0;
  overflow-wrap: anywhere;
}

.ntf_menuItemGlyph {
  flex: 0 0 auto;
  display: block;
  color: var(--dsw-alias-menu-icon);
}

/* Sidebar session-row mute badge (sidebar.session.row.trailing). Non-interactive: the
 * row owns clicks; the badge only carries a host-token coloured struck bell. */
.ntf_rowMuteBadge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  color: var(--dsw-alias-label-tertiary);
}

.ntf_rowMuteGlyph {
  display: block;
}
`;var STYLE_ID="dsh-notify/client.css",STYLE_ATTRIBUTE="data-plugin-css",STYLESHEET=settings_default,installed=null;function injectStyles(){if(installed!==null)return()=>{};if(typeof document>"u")return()=>{};let tag=null;try{let head=document.head;if(head==null)return()=>{};tag=document.createElement("style"),tag.setAttribute(STYLE_ATTRIBUTE,STYLE_ID),tag.textContent=STYLESHEET,head.appendChild(tag)}catch{return()=>{}}let element=tag,handle={remove(){try{element.remove()}catch{}}};return installed=handle,()=>{handle.remove(),installed===handle&&(installed=null)}}var import_react3=require("react");var import_client=require("@deepseek-ai/dsh-client-ui-primitives/client"),PRIMITIVE_NAMES=Object.freeze(["Button","SegmentedControl","Switch"]);var EVENT_SWITCH_VIEWS=["approval","question","completed","failed"];function eventSwitchKeys(view){return view==="question"?["choice","input"]:[view]}function isEventSwitchOn(events,view){return eventSwitchKeys(view).every(key=>events[key])}function eventSwitchPatch(view,next){let patch={};for(let key of eventSwitchKeys(view))patch[key]=next;return patch}var MAX_SESSION_ID_LENGTH=256,MAX_MUTED_SESSION_IDS2=200;function addMutedSession(ids,raw){let value=raw.trim();return value===""||value.length>MAX_SESSION_ID_LENGTH?[...ids]:ids.includes(value)?[...ids]:ids.length>=MAX_MUTED_SESSION_IDS2?[...ids]:[...ids,value]}function removeMutedSession(ids,sessionId){return ids.filter(id=>id!==sessionId)}function toggleMutedSession(ids,sessionId){return sessionId.trim()===""?[...ids]:ids.includes(sessionId)?removeMutedSession(ids,sessionId):addMutedSession(ids,sessionId)}function isSessionMuted(ids,sessionId){return ids.includes(sessionId)}var IDLE_PRESET_MINUTES=[0,1,3,5],IDLE_PRESET_KEYS={0:"settings.idle.option.0",1:"settings.idle.option.1",3:"settings.idle.option.3",5:"settings.idle.option.5"};function idleOptions(minutes){let base=IDLE_PRESET_MINUTES.map(preset=>({value:String(preset),minutes:preset,labelKey:IDLE_PRESET_KEYS[preset]??"settings.idle.option.0"}));return!Number.isFinite(minutes)||IDLE_PRESET_MINUTES.includes(minutes)?base:[...base,{value:String(minutes),minutes,labelKey:"settings.idle.option.custom"}]}function patchEventSwitch(view,next){return{events:eventSwitchPatch(view,next)}}var SESSION_ID_SHORT_CHARS=8;function shortSessionId(sessionId){let trimmed=sessionId.trim();return trimmed.length<=SESSION_ID_SHORT_CHARS?trimmed:`${trimmed.slice(0,SESSION_ID_SHORT_CHARS)}…`}function mutedRows(ids,titles,workspaces){return[...ids].reverse().map(sessionId=>{let resolved=typeof titles?.[sessionId]=="string"?(titles[sessionId]??"").trim():"",workspaceName=typeof workspaces?.[sessionId]=="string"?(workspaces[sessionId]??"").trim():"";return resolved!==""?{sessionId,label:resolved,title:"",resolved:!0,workspaceName}:{sessionId,label:shortSessionId(sessionId),title:sessionId,resolved:!1,workspaceName}})}function sameSettingsPatch(settings,patch){for(let[key,value]of Object.entries(patch))if(key==="events"&&value!==void 0&&typeof value=="object"){for(let[eventKey,flag]of Object.entries(value))if(settings.events[eventKey]!==flag)return!1}else if(key in settings&&settings[key]!==value)return!1;return!0}function defaultsPatch(settings){let defaults=defaultSettings(),patch={};if(!sameEventSwitches(settings.events,defaults.events)){let events={};for(let key of Object.keys(defaults.events))settings.events[key]!==defaults.events[key]&&(events[key]=defaults.events[key]);patch.events=events}let scalarKeys=["enabled","completedPolicy","idleAwayMinutes","keepOnReturn","privacyMode","muteSubagents","muteEnabled","menubarEnabled","menubarLeftClick","menubarShowCount"];for(let key of scalarKeys)settings[key]!==defaults[key]&&(patch[key]=defaults[key]);return Object.keys(patch).length===0?null:patch}function sameEventSwitches(left,right){for(let key of Object.keys(right))if(left[key]!==right[key])return!1;return!0}function kindLabel(kind,t){let key=`settings.kind.${kind}`,text=t(key);return text===key?t("settings.kind.unknown"):text}function reasonLabel(reason,t){let key=`settings.reason.${reason}`,text=t(key);return text===key?t("settings.reason.unknown",{reason}):text}function menubarLeftClickLabelKey(value){return value==="open-menu"?"settings.menubar.leftClick.openMenu":"settings.menubar.leftClick.openApp"}function permissionTone(permission){return permission==="granted"?"ok":permission==="denied"?"error":"neutral"}function connectionTone(phase){return phase==="connected"?"ok":phase==="reconnecting"?"error":"neutral"}function menubarTone(menubar){return menubar==null||!menubar.supported||!menubar.enabled?"neutral":menubar.active?"ok":"neutral"}function describeDiagnostics(state,t){let last,lastTone="neutral";state.lastSuppressed!==null?(last=t("settings.diag.last.suppressed",{kind:kindLabel(state.lastSuppressed.notice,t),reason:reasonLabel(state.lastSuppressed.reason,t)}),lastTone="error"):state.lastNotification!==null?(last=state.settings.privacyMode?t("settings.diag.last.privacy"):t("settings.diag.last.shown",{title:state.lastNotification.title}),lastTone="ok"):last=t("settings.diag.last.none");let test;state.testOutcome===null?test=t("settings.test.none"):state.testOutcome.ok?test=t("settings.test.sent",{kind:kindLabel(state.testOutcome.kind,t),seq:state.testOutcome.seq??0}):test=t("settings.test.error",{code:state.testOutcome.error??"unknown"});let permission=t(`settings.diag.permission.${state.permission}`),connection=t(`settings.diag.phase.${state.pollPhase}`),role=t(`settings.diag.role.${state.role}`),menubar=menubarLabel(state.menubar,t),rows=[{field:"permission",labelKey:"settings.diag.permission",value:permission,tone:permissionTone(state.permission)},{field:"connection",labelKey:"settings.diag.connection",value:connection,tone:connectionTone(state.pollPhase)},{field:"role",labelKey:"settings.diag.role",value:role,tone:"neutral"},{field:"last",labelKey:"settings.diag.last",value:last,tone:lastTone}];return state.menubar!==void 0&&state.menubar!==null&&rows.push({field:"menubar",labelKey:"settings.diag.menubar",value:menubar,tone:menubarTone(state.menubar)}),{rows,permission,connection,role,last,test,menubar}}function hasEnabledChannel(settings,menubar){return settings.enabled?!0:settings.menubarEnabled?menubar!=null?menubar.supported===!0:!0:!1}function allChannelsOff(settings,menubar){return!hasEnabledChannel(settings,menubar)}function describeBanners(state,t){let banners=[];return state.permission==="denied"&&banners.push({id:"permission-denied",text:t("settings.banner.permissionDenied"),tone:"error"}),state.settingsError!==null&&banners.push({id:"settings-error",text:t("settings.banner.settingsError",{code:state.settingsError}),tone:"error"}),state.compatHint==="unknown-host"&&banners.push({id:"unknown-host",text:t("settings.banner.unknownHost"),tone:"neutral"}),banners}function menubarLabel(menubar,t){if(menubar==null)return"";if(!menubar.supported)return t("settings.diag.menubar.unsupported");if(!menubar.enabled)return t("settings.diag.menubar.disabled");let key=menubar.active?"settings.diag.menubar.unread":"settings.diag.menubar.idle";return t(key,{count:menubar.unreadCount})}function looksLikeMacPlatform(){try{let nav=globalThis.navigator;if(nav==null)return!0;let platform=typeof nav.platform=="string"?nav.platform:"",userAgent=typeof nav.userAgent=="string"?nav.userAgent:"";if(/^Node\.js\//.test(userAgent))return!0;let haystack=`${platform} ${userAgent}`;return haystack.trim()===""?!0:/mac/i.test(haystack)}catch{return!0}}function showMenubarCard(menubar,isMacHint){return menubar!=null?menubar.supported!==!1:typeof isMacHint=="boolean"?isMacHint:looksLikeMacPlatform()}function summaryParts(settings,menubar,t,isMacHint){let parts=[t(settings.enabled?"settings.summary.desktopOn":"settings.summary.desktopOff")];return showMenubarCard(menubar,isMacHint)&&parts.push(t(settings.menubarEnabled?"settings.summary.menubarOn":"settings.summary.menubarOff")),parts}var import_jsx_runtime=require("react/jsx-runtime");function SettingsCardShell(props){return(0,import_jsx_runtime.jsxs)("section",{className:"ntf_card","data-dsh-notify-card":props.card,"aria-labelledby":props.titleId,children:[props.title===void 0?null:(0,import_jsx_runtime.jsx)("h3",{className:"ntf_cardTitle",id:props.titleId,children:props.title}),(0,import_jsx_runtime.jsx)("div",{className:"ntf_cardBody",children:props.children})]})}function SettingsRow(props){let primary=props.primary===!0;return(0,import_jsx_runtime.jsxs)("div",{className:primary?"ntf_row ntf_rowPrimary":"ntf_row","data-dsh-notify-row":props.row,children:[(0,import_jsx_runtime.jsxs)("div",{className:"ntf_rowText",children:[(0,import_jsx_runtime.jsx)("span",{className:primary?"ntf_label ntf_labelPrimary":"ntf_label",id:props.labelId,children:props.label}),props.hint===void 0?null:(0,import_jsx_runtime.jsx)("span",{className:"ntf_hint",id:props.hintId,children:props.hint})]}),(0,import_jsx_runtime.jsx)("div",{className:"ntf_control",children:props.children})]})}var import_jsx_runtime2=require("react/jsx-runtime");function DesktopNotifyCard(props){let{settings,update,t,idPrefix}=props,menubarVisible=props.menubarVisible!==!1,idle=idleOptions(settings.idleAwayMinutes),labelId=`${idPrefix}-enabled`;return(0,import_jsx_runtime2.jsxs)(SettingsCardShell,{card:"desktop",titleId:labelId,children:[(0,import_jsx_runtime2.jsx)(SettingsRow,{row:"enabled",primary:!0,labelId,hintId:`${idPrefix}-enabled-hint`,label:t("settings.enabled.label"),hint:t(menubarVisible?"settings.enabled.hint":"settings.enabled.hintNoMenubar"),children:(0,import_jsx_runtime2.jsx)(import_client.Switch,{label:t("settings.enabled.label"),checked:settings.enabled,onChange:next=>update({enabled:next}),describedBy:`${idPrefix}-enabled-hint`})}),settings.enabled?(0,import_jsx_runtime2.jsx)(SettingsRow,{row:"idleAwayMinutes",labelId:`${idPrefix}-idle`,hintId:`${idPrefix}-idle-hint`,label:t("settings.idle.title"),hint:t("settings.idle.hint"),children:(0,import_jsx_runtime2.jsx)(import_client.SegmentedControl,{id:`${idPrefix}-idle`,label:t("settings.idle.title"),value:String(settings.idleAwayMinutes),options:idle.map(option=>({value:option.value,label:t(option.labelKey,{minutes:option.minutes})})),onChange:next=>{let minutes=Number(next);Number.isInteger(minutes)&&update({idleAwayMinutes:minutes})}})}):null]})}var import_jsx_runtime3=require("react/jsx-runtime"),TEST_TRIGGERS=[{kind:"approval",labelKey:"settings.test.approval"},{kind:"completed",labelKey:"settings.test.completed"},{kind:"failed",labelKey:"settings.test.failed"}];function dotClass(tone){return tone==="ok"?"ntf_dot ntf_dotOk":tone==="error"?"ntf_dot ntf_dotError":"ntf_dot"}function DeveloperPanel(props){let{diagnostics,testOutcome,onTest,t}=props,diag=describeDiagnostics(diagnostics,t),statusClass=testOutcome===null?"ntf_status":testOutcome.ok?"ntf_status ntf_statusOk":"ntf_status ntf_statusError",channelOn=hasEnabledChannel(diagnostics.settings,diagnostics.menubar),menubarOnly=channelOn&&diagnostics.settings.enabled===!1;return(0,import_jsx_runtime3.jsxs)("div",{className:"ntf_devPanel","data-dsh-notify-developer":"",children:[(0,import_jsx_runtime3.jsx)("div",{className:"ntf_row",children:(0,import_jsx_runtime3.jsx)("div",{className:"ntf_rowText",children:(0,import_jsx_runtime3.jsx)("span",{className:"ntf_hint",children:t("settings.test.hint")})})}),(0,import_jsx_runtime3.jsx)("div",{className:"ntf_actions",children:TEST_TRIGGERS.map(trigger=>(0,import_jsx_runtime3.jsx)(import_client.Button,{variant:"outline",size:"sm","data-dsh-notify-test":trigger.kind,disabled:!channelOn,onClick:()=>onTest(trigger.kind),children:t(trigger.labelKey)},trigger.kind))}),(0,import_jsx_runtime3.jsx)("span",{className:statusClass,"data-dsh-notify-test-status":"","aria-live":"polite",children:diag.test}),menubarOnly?(0,import_jsx_runtime3.jsx)("span",{className:"ntf_hint","data-dsh-notify-test-menubar-only":"",children:t("settings.test.menubarOnly")}):null,channelOn?null:(0,import_jsx_runtime3.jsx)("span",{className:"ntf_hint","data-dsh-notify-test-channels-off":"",children:t("settings.test.channelsOff")}),(0,import_jsx_runtime3.jsx)("dl",{className:"ntf_diag","data-dsh-notify-diag":"","aria-live":"polite",children:diag.rows.map(row=>(0,import_jsx_runtime3.jsxs)("div",{className:"ntf_diagRow",children:[(0,import_jsx_runtime3.jsx)("dt",{className:"ntf_diagTerm",children:t(row.labelKey)}),(0,import_jsx_runtime3.jsxs)("dd",{className:"ntf_diagValue","data-dsh-notify-diag-field":row.field,children:[(0,import_jsx_runtime3.jsx)("span",{className:dotClass(row.tone),"data-dsh-notify-diag-tone":row.tone,"aria-hidden":"true"}),(0,import_jsx_runtime3.jsx)("span",{className:"ntf_diagText",children:row.value})]})]},row.field))})]})}var import_jsx_runtime4=require("react/jsx-runtime"),LEFT_CLICK_OPTIONS=["open-app","open-menu"];function MenubarCard(props){let{settings,update,t,idPrefix}=props,labelId=`${idPrefix}-menubar`;return(0,import_jsx_runtime4.jsxs)(SettingsCardShell,{card:"menubar",titleId:labelId,children:[(0,import_jsx_runtime4.jsx)(SettingsRow,{row:"menubarEnabled",primary:!0,labelId,hintId:`${idPrefix}-menubar-hint`,label:t("settings.menubar.label"),hint:t("settings.menubar.hint"),children:(0,import_jsx_runtime4.jsx)(import_client.Switch,{label:t("settings.menubar.label"),checked:settings.menubarEnabled,onChange:next=>update({menubarEnabled:next}),describedBy:`${idPrefix}-menubar-hint`})}),settings.menubarEnabled?(0,import_jsx_runtime4.jsxs)(import_jsx_runtime4.Fragment,{children:[(0,import_jsx_runtime4.jsx)(SettingsRow,{row:"menubarLeftClick",labelId:`${idPrefix}-menubar-left`,hintId:`${idPrefix}-menubar-left-hint`,label:t("settings.menubar.leftClick"),hint:t("settings.menubar.leftClick.hint"),children:(0,import_jsx_runtime4.jsx)(import_client.SegmentedControl,{id:`${idPrefix}-menubar-left`,label:t("settings.menubar.leftClick"),value:settings.menubarLeftClick,options:LEFT_CLICK_OPTIONS.map(value=>({value,label:t(menubarLeftClickLabelKey(value))})),onChange:next=>update({menubarLeftClick:next})})}),(0,import_jsx_runtime4.jsx)(SettingsRow,{row:"menubarShowCount",labelId:`${idPrefix}-menubar-count`,hintId:`${idPrefix}-menubar-count-hint`,label:t("settings.menubar.showCount"),hint:t("settings.menubar.showCount.hint"),children:(0,import_jsx_runtime4.jsx)(import_client.Switch,{label:t("settings.menubar.showCount"),checked:settings.menubarShowCount,onChange:next=>update({menubarShowCount:next}),describedBy:`${idPrefix}-menubar-count-hint`})})]}):null]})}var import_react=require("react");var import_jsx_runtime5=require("react/jsx-runtime"),EVENT_SWITCH_LABEL_KEYS={approval:"settings.events.approval",question:"settings.events.question",completed:"settings.events.completed",failed:"settings.events.failed"};function RulesCard(props){let{settings,menubar,mutedSessionTitles,update,t,idPrefix}=props,[mutedOpen,setMutedOpen]=(0,import_react.useState)(!1),menubarVisible=props.menubarVisible!==!1,muted=settings.mutedSessionIds,mutedEnabled=settings.muteEnabled!==!1,rows=mutedRows(muted,mutedSessionTitles,props.mutedSessionWorkspaces??{}),mutedSummary=mutedEnabled?muted.length===0?t("settings.muted.summaryNone"):t("settings.muted.summaryCount",{count:muted.length}):muted.length===0?t("settings.muted.summaryDisabled"):t("settings.muted.summaryDisabledKept",{count:muted.length}),titleId=`${idPrefix}-rules-card`,channelsOff=allChannelsOff(settings,menubar);return(0,import_jsx_runtime5.jsxs)(SettingsCardShell,{card:"rules",title:t("settings.card.rules"),titleId,children:[channelsOff?(0,import_jsx_runtime5.jsx)("p",{className:"ntf_channelNote","data-dsh-notify-channels-off":"",children:t("settings.rules.allChannelsOff")}):null,(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_gridHead",children:[(0,import_jsx_runtime5.jsx)("span",{className:"ntf_label",id:`${idPrefix}-events`,children:t("settings.events.title")}),(0,import_jsx_runtime5.jsx)("span",{className:"ntf_hint",id:`${idPrefix}-events-hint`,children:t("settings.events.hint")})]}),(0,import_jsx_runtime5.jsx)("div",{className:"ntf_eventGrid",role:"group","aria-labelledby":`${idPrefix}-events`,"aria-describedby":`${idPrefix}-events-hint`,children:EVENT_SWITCH_VIEWS.map(view=>{let label=t(EVENT_SWITCH_LABEL_KEYS[view]),hintId=`${idPrefix}-events-hint`;return(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_eventCell","data-dsh-notify-row":`event-${view}`,children:[(0,import_jsx_runtime5.jsx)("button",{type:"button",className:"ntf_eventLabelButton",onClick:()=>update(patchEventSwitch(view,!isEventSwitchOn(settings.events,view))),children:label}),(0,import_jsx_runtime5.jsx)(import_client.Switch,{label,checked:isEventSwitchOn(settings.events,view),onChange:next=>update(patchEventSwitch(view,next)),describedBy:hintId})]},view)})}),(0,import_jsx_runtime5.jsx)(SettingsRow,{row:"privacyMode",labelId:`${idPrefix}-privacy`,hintId:`${idPrefix}-privacy-hint`,label:t("settings.rules.privacy.label"),hint:t(menubarVisible?"settings.rules.privacy.hint":"settings.rules.privacy.hintNoMenubar"),children:(0,import_jsx_runtime5.jsx)(import_client.Switch,{label:t("settings.rules.privacy.label"),checked:settings.privacyMode,onChange:next=>update({privacyMode:next}),describedBy:`${idPrefix}-privacy-hint`})}),(0,import_jsx_runtime5.jsx)(SettingsRow,{row:"muteSubagents",labelId:`${idPrefix}-subagent`,hintId:`${idPrefix}-subagent-hint`,label:t("settings.rules.subagent.label"),hint:t(menubarVisible?"settings.rules.subagent.hint":"settings.rules.subagent.hintNoMenubar"),children:(0,import_jsx_runtime5.jsx)(import_client.Switch,{label:t("settings.rules.subagent.label"),checked:settings.muteSubagents,onChange:next=>update({muteSubagents:next}),describedBy:`${idPrefix}-subagent-hint`})}),(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_row ntf_mutedHead","data-dsh-notify-row":"muted",children:[(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_rowText",children:[(0,import_jsx_runtime5.jsx)("span",{className:"ntf_label",children:t("settings.muted.title")}),(0,import_jsx_runtime5.jsx)("span",{className:"ntf_hint",id:`${idPrefix}-muted-hint`,children:mutedSummary})]}),(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_control",children:[mutedEnabled?(0,import_jsx_runtime5.jsx)(import_client.Button,{variant:"ghost",size:"sm","aria-expanded":mutedOpen,"data-dsh-notify-muted-toggle":"",onClick:()=>setMutedOpen(v=>!v),children:t(mutedOpen?"settings.muted.collapse":"settings.muted.manage")}):null,(0,import_jsx_runtime5.jsx)(import_client.Switch,{label:t("settings.muted.toggleLabel"),checked:mutedEnabled,onChange:next=>{update({muteEnabled:next}),next||setMutedOpen(!1)},describedBy:`${idPrefix}-muted-hint`})]})]}),mutedOpen&&mutedEnabled?(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_mutedPanel",children:[(0,import_jsx_runtime5.jsx)("div",{className:"ntf_mutedList","data-dsh-notify-muted-list":"",children:rows.length===0?(0,import_jsx_runtime5.jsx)("span",{className:"ntf_mutedEmpty",children:t("settings.muted.empty")}):rows.map(row=>{let meta=(0,import_jsx_runtime5.jsxs)(import_jsx_runtime5.Fragment,{children:[(0,import_jsx_runtime5.jsx)("span",{className:"ntf_mutedId",title:row.title===""?void 0:row.title,children:row.label}),row.workspaceName!==""?(0,import_jsx_runtime5.jsx)("span",{className:"ntf_mutedWorkspace",children:row.workspaceName}):null]});return(0,import_jsx_runtime5.jsxs)("div",{className:"ntf_mutedItem","data-dsh-notify-muted-item":row.sessionId,children:[props.onOpenSession===void 0?(0,import_jsx_runtime5.jsx)("div",{className:"ntf_mutedMeta",children:meta}):(0,import_jsx_runtime5.jsx)("button",{type:"button",className:"ntf_mutedOpen","data-dsh-notify-muted-open":row.sessionId,onClick:()=>props.onOpenSession?.(row.sessionId),children:meta}),(0,import_jsx_runtime5.jsx)(import_client.Button,{variant:"ghost",size:"sm","aria-label":t("settings.muted.removeAria",{session:row.resolved?row.label:row.sessionId}),onClick:()=>update({mutedSessionIds:muted.filter(id=>id!==row.sessionId)}),children:t("settings.muted.remove")})]},row.sessionId)})}),muted.length>=2?(0,import_jsx_runtime5.jsx)("div",{className:"ntf_mutedFooter",children:(0,import_jsx_runtime5.jsx)(import_client.Button,{variant:"ghost",size:"sm","data-dsh-notify-muted-clear":"",onClick:()=>update({mutedSessionIds:[]}),children:t("settings.muted.clearAll")})}):null]}):null]})}var import_react2=require("react");function resolveSettingsRuntime(explicit){return explicit??runtimeHolder.current}function fallbackState(){return{ready:!1,role:"stopped",bootId:"",seq:0,pendingCount:0,badgeCount:0,activeKeys:[],currentSessionKey:null,settings:defaultSettings(),lastNotification:null,lastSuppressed:null,showCount:0,lastEventSeq:0,pollPhase:"idle",permission:"default",testOutcome:null,settingsError:null,locale:"zh",hostVersion:null,supportedHosts:[],compatHint:null,malformedEvents:0,menubar:null,mutedSessionTitles:{},mutedSessionWorkspaces:{}}}var noopSubscribe=()=>()=>{},fallbackSnapshot=fallbackState(),fallbackTranslators={zh:createI18n("zh"),en:createI18n("en")};function useSettingsRuntime(explicit){return resolveSettingsRuntime(explicit)}function useRuntimeState(runtime){let subscribe=(0,import_react2.useCallback)(onChange=>runtime===null?noopSubscribe():runtime.subscribe(onChange),[runtime]),getSnapshot=(0,import_react2.useCallback)(()=>runtime===null?fallbackSnapshot:runtime.getSnapshot(),[runtime]);return(0,import_react2.useSyncExternalStore)(subscribe,getSnapshot,getSnapshot)}function useTranslate(runtime,state){let fallbackLocale=state.locale??"zh";return(0,import_react2.useMemo)(()=>runtime!==null?runtime.translate:fallbackTranslators[fallbackLocale]??fallbackTranslators.zh,[runtime,fallbackLocale])}var import_jsx_runtime6=require("react/jsx-runtime"),RESET_CONFIRM_MS=3e3;function SettingsSummaryView(props={}){let runtime=useSettingsRuntime(props.runtime),state=useRuntimeState(runtime),t=useTranslate(runtime,state),parts=summaryParts(state.settings,state.menubar,t,looksLikeMacPlatform());return(0,import_jsx_runtime6.jsx)("span",{className:"ntf_summary","data-dsh-notify-summary":"",children:parts.join(t("settings.summary.join"))})}function SettingsSection(props={}){return props.view==="summary"?(0,import_jsx_runtime6.jsx)(SettingsSummaryView,{runtime:props.runtime}):(0,import_jsx_runtime6.jsx)(SettingsPageView,{runtime:props.runtime,close:props.close})}var SettingsConfigView=SettingsSection;function SettingsPageView(props={}){let runtime=useSettingsRuntime(props.runtime),state=useRuntimeState(runtime),t=useTranslate(runtime,state),settings=state.settings,baseId=(0,import_react3.useId)(),[developerOpen,setDeveloperOpen]=(0,import_react3.useState)(!1),[resetArmed,setResetArmed]=(0,import_react3.useState)(!1),resetTimer=(0,import_react3.useRef)(null);(0,import_react3.useEffect)(()=>()=>{resetTimer.current!==null&&clearTimeout(resetTimer.current)},[]),(0,import_react3.useEffect)(()=>{runtime!==null&&runtime.refreshHealth?.()},[runtime]),(0,import_react3.useEffect)(()=>{if(!developerOpen||runtime===null)return;let scope=globalThis,win=scope.window,doc=scope.document,refresh=()=>{runtime.refreshHealth?.()},onVisibility=()=>{let state2;try{state2=doc?.visibilityState}catch{state2=void 0}state2==="visible"&&refresh()};try{win?.addEventListener("focus",refresh),doc?.addEventListener("visibilitychange",onVisibility)}catch{}return()=>{try{win?.removeEventListener("focus",refresh),doc?.removeEventListener("visibilitychange",onVisibility)}catch{}}},[developerOpen,runtime]);let banners=describeBanners(state,t),menubarVisible=showMenubarCard(state.menubar,looksLikeMacPlatform()),resetPatch=defaultsPatch(settings),resetSignature=resetPatch===null?"":JSON.stringify(resetPatch);(0,import_react3.useEffect)(()=>{resetTimer.current!==null&&(clearTimeout(resetTimer.current),resetTimer.current=null),setResetArmed(!1)},[resetSignature]);let update=patch=>{runtime===null||sameSettingsPatch(settings,patch)||runtime.updateSettings(patch)},onOpenSession=runtime?.openSession===void 0?void 0:sessionId=>{try{props.close?.()}catch{}runtime?.openSession?.(sessionId)},onDeveloperChange=next=>{setDeveloperOpen(next),next&&runtime!==null&&runtime.refreshHealth?.()},disarmReset=()=>{resetTimer.current!==null&&clearTimeout(resetTimer.current),resetTimer.current=null,setResetArmed(!1)},onResetClick=()=>{if(resetPatch!==null){if(!resetArmed){setResetArmed(!0),resetTimer.current!==null&&clearTimeout(resetTimer.current),resetTimer.current=setTimeout(()=>{resetTimer.current=null,setResetArmed(!1)},RESET_CONFIRM_MS);return}disarmReset(),update(resetPatch)}};return(0,import_jsx_runtime6.jsxs)("div",{className:"ntf_active","data-dsh-notify-settings":"","aria-label":t("settings.page.aria"),children:[banners.length===0?null:(0,import_jsx_runtime6.jsx)("div",{className:"ntf_banners","data-dsh-notify-banners":"",children:banners.map(banner=>(0,import_jsx_runtime6.jsx)("p",{className:banner.tone==="error"?"ntf_banner ntf_bannerError":"ntf_banner","data-dsh-notify-banner":banner.id,role:banner.tone==="error"?"alert":"status",children:banner.text},banner.id))}),(0,import_jsx_runtime6.jsx)(DesktopNotifyCard,{settings,update,t,idPrefix:baseId,menubarVisible}),menubarVisible?(0,import_jsx_runtime6.jsx)(MenubarCard,{settings,update,t,idPrefix:baseId}):null,(0,import_jsx_runtime6.jsx)(RulesCard,{settings,menubar:state.menubar,menubarVisible,mutedSessionTitles:state.mutedSessionTitles,mutedSessionWorkspaces:state.mutedSessionWorkspaces??{},onOpenSession,update,t,idPrefix:baseId}),(0,import_jsx_runtime6.jsx)("section",{className:"ntf_card","data-dsh-notify-card":"developer","data-dsh-notify-toolbar":"","aria-labelledby":`${baseId}-developer`,children:(0,import_jsx_runtime6.jsxs)("div",{className:"ntf_cardBody",children:[(0,import_jsx_runtime6.jsx)(SettingsRow,{row:"developer",primary:!0,labelId:`${baseId}-developer`,hintId:`${baseId}-developer-hint`,label:t("settings.toolbar.developer"),hint:t("settings.toolbar.developer.hint"),children:(0,import_jsx_runtime6.jsx)(import_client.Switch,{label:t("settings.toolbar.developer"),checked:developerOpen,onChange:onDeveloperChange,describedBy:`${baseId}-developer-hint`})}),developerOpen?(0,import_jsx_runtime6.jsx)(DeveloperPanel,{diagnostics:{permission:state.permission,pollPhase:state.pollPhase,role:state.role,settings,lastNotification:state.lastNotification,lastSuppressed:state.lastSuppressed,testOutcome:state.testOutcome,settingsError:state.settingsError,compatHint:state.compatHint,menubar:state.menubar},testOutcome:state.testOutcome,onTest:kind=>{runtime!==null&&runtime.triggerTest(kind)},t}):null]})}),(0,import_jsx_runtime6.jsx)("div",{className:"ntf_footer",children:(0,import_jsx_runtime6.jsx)(import_client.Button,{variant:"ghost",size:"sm","data-dsh-notify-reset":"",disabled:resetPatch===null,onClick:onResetClick,children:t(resetArmed?"settings.toolbar.reset.confirm":"settings.toolbar.reset")})})]})}var import_jsx_runtime7=require("react/jsx-runtime");function BellGlyph(props){return(0,import_jsx_runtime7.jsxs)("svg",{width:props.size,height:props.size,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.75,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":"true",className:props.className,children:[(0,import_jsx_runtime7.jsx)("path",{d:"M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"}),(0,import_jsx_runtime7.jsx)("path",{d:"M13.73 21a2 2 0 0 1-3.46 0"}),props.struck?(0,import_jsx_runtime7.jsx)("path",{d:"M2 2l20 20"}):null]})}var import_jsx_runtime8=require("react/jsx-runtime");function SessionMenuMuteItem(props){let runtime=useSettingsRuntime(props.runtime),state=useRuntimeState(runtime),t=useTranslate(runtime,state);if(state.settings.muteEnabled===!1)return null;let muted=isSessionMuted(state.settings.mutedSessionIds,props.sessionId),setMenuOpen=(typeof props.useMenuOpenState=="function"?props.useMenuOpenState():[!0,()=>{}])[1],rawDisplayTitle=(props.displayTitle??"").trim(),title=rawDisplayTitle===""?t("settings.menu.noTitle"):rawDisplayTitle,label=t(muted?"settings.menu.unmute":"settings.menu.mute"),ariaLabel=muted?t("settings.menu.unmuteAria",{title}):t("settings.menu.muteAria",{title}),onClick=()=>{try{setMenuOpen(!1)}catch{}if(runtime===null)return;let next=toggleMutedSession(state.settings.mutedSessionIds,props.sessionId);!muted&&next.includes(props.sessionId)&&rawDisplayTitle!==""&&runtime.rememberSessionTitle?.(props.sessionId,rawDisplayTitle),runtime.updateSettings({mutedSessionIds:next})};return(0,import_jsx_runtime8.jsxs)("button",{type:"button",role:"menuitem",className:"ntf_menuItem","data-dsh-notify-mute-item":props.sessionId,"data-muted":muted?"true":"false","aria-label":ariaLabel,onClick,children:[(0,import_jsx_runtime8.jsx)(BellGlyph,{size:14,struck:!muted,className:"ntf_menuItemGlyph"}),(0,import_jsx_runtime8.jsx)("span",{className:"ntf_menuItemLabel",children:label})]})}var import_jsx_runtime9=require("react/jsx-runtime");function SessionRowMuteBadge(props){let runtime=useSettingsRuntime(props.runtime),state=useRuntimeState(runtime),t=useTranslate(runtime,state);if(state.settings.muteEnabled===!1||!isSessionMuted(state.settings.mutedSessionIds,props.sessionId))return null;let tooltip=t("settings.muted.rowBadgeTooltip");return(0,import_jsx_runtime9.jsx)("span",{className:"ntf_rowMuteBadge","data-dsh-notify-row-muted":props.sessionId,title:tooltip,"aria-label":tooltip,children:(0,import_jsx_runtime9.jsx)(BellGlyph,{size:12,struck:!0,className:"ntf_rowMuteGlyph"})})}var inject=["uiSession","uiWorkspace","locale","slots"],BUNDLE_CONFIG_KEY="@ztqing4agents/dsh-notify",SETTINGS_LOCALE_NS="pluginManager",SESSION_MUTE_ITEM_ID="dsh-notify:session-mute",SESSION_MUTE_ITEM_ORDER=500,SESSION_ROW_MUTE_BADGE_ID="dsh-notify:session-mute-badge",SESSION_ROW_MUTE_BADGE_ORDER=500;function registerSeats(ctx){let slots=ctx.slots;if(slots==null)return[];let disposers=[],register=(name,registration,component)=>{try{let dispose=slots.inject(name,()=>slots.register(registration,component));typeof dispose=="function"&&disposers.push(dispose)}catch{}};return register("plugins.bundle.config",{name:"plugins.bundle.config",key:BUNDLE_CONFIG_KEY,locale:SETTINGS_LOCALE_NS},SettingsConfigView),register("sidebar.workspaces.session.menu.item",{name:"sidebar.workspaces.session.menu.item",id:SESSION_MUTE_ITEM_ID,order:SESSION_MUTE_ITEM_ORDER},SessionMenuMuteItem),register("sidebar.session.row.trailing",{name:"sidebar.session.row.trailing",id:SESSION_ROW_MUTE_BADGE_ID,order:SESSION_ROW_MUTE_BADGE_ORDER},SessionRowMuteBadge),disposers}function apply(ctx){let runtime=createAppRuntime({ctx});runtimeHolder.current=runtime;let removeStyles=injectStyles(),seatDisposers=[];try{seatDisposers=registerSeats(ctx)}catch{seatDisposers=[]}try{typeof ctx.effect=="function"&&ctx.effect(()=>()=>{for(let dispose of seatDisposers.splice(0))try{dispose()}catch{}removeStyles(),runtimeHolder.current===runtime&&(runtimeHolder.current=null),runtime.dispose()},"dsh-notify: runtime")}catch{}}
		return module.exports;
	}
});
