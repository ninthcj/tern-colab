--!strict
-- tern-colab: Google Colab GPU/CU monitor, multi-account runtime manager, WS keep-alive, proxy engine, and sniper panel for Tern.
local panel = require("./panel")

local HOME = tern.getenv("USERPROFILE") or tern.getenv("HOME") or ""
local DATA_DIR = tern.getenv("TERN_COLAB_DATA_DIR") or (HOME .. "/.config/tern-colab")
local STATE_PATH = DATA_DIR .. "/state.json"
local CLI_PATH = (string.gsub(tern.plugin.dir, "\\", "/")) .. "/backend/cli.mjs"

local POLL_MS = 2000
local WIDGET_ID = "colab"

local last_raw: string? = nil
local last_state: any = {
	tier = "NONE",
	ccu = {},
	runtimes = {},
	all_runtimes = {},
	specs = {},
	accounts = {},
	sniper = { running = false, status_text = "Starting daemon…" },
	keep_alive = { enabled = true },
	proxy = {},
	config = {},
}
local state_initialized: boolean = false
local last_acquired_seen: string = ""
local widget_view: any = nil
local status_segments: { any } = {
	{ text = "Colab", icon = "cpu", command = "tern-colab:panel" },
}
local active_cx: any = nil

local function fmt_cu(v: any): string
	if type(v) ~= "number" then
		return "—"
	end
	if v >= 100 then
		return string.format("%.0f CU", v)
	end
	return string.format("%.1f CU", v)
end

local function split_rt_key(raw: string): (string, string)
	local sep = string.find(raw, "|", 1, true)
	if sep then
		return string.sub(raw, 1, sep - 1), string.sub(raw, sep + 1)
	end
	return "", raw
end

local function find_runtime(state: any, acc_id: string, rt_name: string): any
	local list = state.all_runtimes or state.runtimes or {}
	for _, rt in ipairs(list) do
		if tostring(rt.name or "") == rt_name and (acc_id == "" or tostring(rt.account_id or "") == acc_id) then
			return rt
		end
	end
	return nil
end

local function rebuild_chrome(state: any)
	local runtimes = state.all_runtimes or state.runtimes or {}
	local ccu = state.ccu or {}
	local accounts = state.accounts or {}
	local multi_acc = #accounts > 1
	local balance = if multi_acc and type(state.total_balance) == "number" then state.total_balance else ccu.balance
	local rate = if multi_acc and type(state.total_hourly_rate) == "number" then state.total_hourly_rate else ccu.hourly_rate
	local sniper = state.sniper or {}
	local acc = state.active_account

	local label = "Colab"
	local tone: string? = nil
	if sniper.running then
		label = "Sniping #" .. tostring(sniper.attempts or 0)
		tone = "warn"
	elseif #runtimes > 0 then
		local first = runtimes[1]
		local accel = tostring(first.accelerator or "CPU")
		if accel == "NONE" then
			accel = "CPU"
		end
		local suffix = if #runtimes > 1 then "×" .. tostring(#runtimes) else ""
		label = accel .. suffix .. " " .. fmt_cu(balance)
		tone = "ok"
	elseif acc ~= nil and type(balance) == "number" then
		label = fmt_cu(balance)
	end

	status_segments = {
		{ text = label, icon = "cpu", tone = tone, command = "tern-colab:panel" },
	}

	local rows: { any } = {}
	if acc ~= nil then
		table.insert(rows, {
			id = "acct",
			label = tostring(acc.label or acc.email) .. (if multi_acc then " (+" .. tostring(#accounts - 1) .. ")" else ""),
			value = tostring(state.tier or ""),
		})
		table.insert(rows, {
			id = "cu",
			label = if multi_acc then "Total Balance" else "Balance",
			value = fmt_cu(balance) .. (if type(rate) == "number" and rate > 0 then string.format(" (%.2f/h)", rate) else ""),
		})
	else
		table.insert(rows, { id = "acct", label = "Status", value = "Not signed in" })
	end

	if #runtimes > 0 then
		for i, rt in ipairs(runtimes) do
			if i <= 3 then
				local rt_lbl = tostring(rt.label or "Runtime")
				if multi_acc and type(rt.account_label) == "string" and rt.account_label ~= "" then
					rt_lbl ..= " [" .. rt.account_label .. "]"
				end
				table.insert(rows, {
					id = "rt-" .. tostring(i),
					label = rt_lbl,
					value = tostring(rt.state or "RUNNING"),
				})
			end
		end
	else
		table.insert(rows, { id = "rt-none", label = "Runtimes", value = "None" })
	end

	if sniper.running then
		table.insert(rows, {
			id = "sniper",
			label = "Sniper",
			value = tostring(sniper.status_text or "Active"),
		})
	end

	table.insert(rows, {
		id = "open",
		label = "Colab Panel",
		buttons = {
			{ id = "panel", label = "Open Panel" },
			{ id = "keepalive", label = "Keep-Alive" },
			{ id = "refresh", label = "Refresh" },
		},
	})

	widget_view = {
		text = label,
		tone = tone,
		card = {
			title = "Google Colab",
			rows = rows,
		},
	}
	pcall(tern.chrome.refresh)
end

local function read_state_now(cx: any?, force_open: boolean?)
	local ok, raw = pcall(tern.fs.read, STATE_PATH, 512 * 1024)
	if ok and type(raw) == "string" and raw ~= "" and raw ~= last_raw then
		local dec_ok, decoded = pcall(tern.json.decode, raw)
		if dec_ok and type(decoded) == "table" then
			last_raw = raw
			last_state = decoded
			rebuild_chrome(last_state)

			local sniper = last_state.sniper
			local acq_at = if type(sniper) == "table" and type(sniper.last_acquired_at) == "string" then sniper.last_acquired_at else ""
			if not state_initialized then
				last_acquired_seen = acq_at
				state_initialized = true
			elseif acq_at ~= "" and acq_at ~= last_acquired_seen then
				last_acquired_seen = acq_at
				if cx then
					local acquired_label = tostring(sniper.last_acquired_label or "Runtime ready")
					pcall(function()
						cx:toast("info", "Colab GPU Acquired", acquired_label)
						cx:notify({
							title = "Colab GPU Acquired",
							body = acquired_label,
							id = "tern-colab-acquired",
							sound = true,
							pane = panel.pane,
						})
					end)
				end
			end
		end
	end
	if cx then
		panel.show(cx, last_state, last_raw or "init", force_open == true)
	end
end

local function run_cli(args: { string }, cx: any?, toast_ok: string?, timeout_ms: number?, on_done: ((any) -> ())?)
	local argv = { "node", CLI_PATH }
	for _, a in ipairs(args) do
		table.insert(argv, a)
	end
	tern.process.run(argv, { timeout_ms = timeout_ms or 25000 }, function(res: any)
		local out_str = if type(res) == "table" and type(res.stdout) == "string" then res.stdout else ""
		local dec_ok, parsed = pcall(tern.json.decode, out_str)
		if dec_ok and type(parsed) == "table" then
			if parsed.ok == false and cx then
				pcall(function()
					cx:toast("error", "Colab", tostring(parsed.error or "Command failed"))
				end)
			elseif toast_ok and cx then
				pcall(function()
					cx:toast("info", "Colab", toast_ok)
				end)
			end
			if on_done then
				pcall(on_done, parsed)
			end
		end
		read_state_now(cx or active_cx, false)
	end)
end

local function open_panel(cx: any)
	active_cx = cx
	panel.restore(cx)
	read_state_now(cx, true)
	run_cli({ "refresh" }, cx, nil, 30000)
end

local function pick_account(cx: any, title: string, on_pick: (string, any) -> ())
	local accounts = last_state.accounts or {}
	if #accounts == 0 then
		cx:toast("warn", "Colab", "No accounts connected")
		return
	end
	local items: { any } = {}
	for _, a in ipairs(accounts) do
		local id = tostring(a.id or "")
		local bal = if type(a.balance) == "number" then string.format("%.1f CU", a.balance) else ""
		local detail = tostring(a.email or id)
		if bal ~= "" then
			detail ..= " · " .. bal
		end
		table.insert(items, {
			label = tostring(a.label or id),
			detail = detail,
			current = a.active == true,
			account_id = id,
		})
	end
	cx:pick({
		items = items,
		placeholder = title,
		icon = "users",
		action = "select",
	}):next(function(choice: any, _err: string?, fresh_cx: any?)
		if choice and type(choice.account_id) == "string" then
			on_pick(choice.account_id, fresh_cx or cx)
		end
	end)
end

tern.command({
	id = "panel",
	title = "Colab: Open Panel",
	icon = "cpu",
	keys = { "shift+alt+c" },
	run = open_panel,
})

tern.command({
	id = "refresh",
	title = "Colab: Refresh",
	icon = "refresh-cw",
	run = function(cx: any)
		active_cx = cx
		run_cli({ "refresh" }, cx, "Refreshed Colab status", 30000)
	end,
})

tern.command({
	id = "keepalive",
	title = "Colab: Trigger Keep-Alive",
	icon = "heart-pulse",
	run = function(cx: any)
		active_cx = cx
		run_cli({ "keepalive" }, cx, "Keep-Alive heartbeat sent", 35000)
	end,
})

tern.command({
	id = "toggle-keepalive",
	title = "Colab: Toggle Keep-Alive",
	icon = "heart-pulse",
	run = function(cx: any)
		active_cx = cx
		local cur = last_state.config and last_state.config.keep_alive_enabled == true
		local next_val = if cur then "false" else "true"
		run_cli({ "set-config", "keep_alive_enabled", next_val }, cx, "Keep-Alive " .. (if cur then "disabled" else "enabled"), 15000)
	end,
})

tern.command({
	id = "switch-account",
	title = "Colab: Switch Account",
	icon = "users",
	run = function(cx: any)
		active_cx = cx
		pick_account(cx, "Switch Google Colab account", function(acc_id: string, use_cx: any)
			run_cli({ "switch-account", acc_id }, use_cx, "Switched Colab account", 30000)
		end)
	end,
})

tern.command({
	id = "proxy-detect",
	title = "Colab: Detect & Test Proxy",
	icon = "globe",
	run = function(cx: any)
		active_cx = cx
		run_cli({ "proxy-detect" }, cx, nil, 15000, function(res: any)
			local count = if type(res.candidates) == "table" then #res.candidates else 0
			cx:toast("info", "Colab Proxy", "Detected " .. tostring(count) .. " local proxy candidate(s)")
		end)
	end,
})

tern.command({
	id = "sniper-stop",
	title = "Colab: Stop Sniper",
	icon = "square",
	run = function(cx: any)
		active_cx = cx
		run_cli({ "sniper-stop" }, cx, "Sniper stopped", 15000)
	end,
})

pcall(tern.chrome.widget, WIDGET_ID, {
	name = "Colab",
	description = "Google Colab CU balance, active GPU runtimes, and sniper queue",
	icon = "cpu",
	styles = { "text", "bar", "ring" },
	render = function(_pane: any): any
		return widget_view
	end,
})

pcall(tern.chrome.status, function(_pane: any): any
	return status_segments
end)

pcall(tern.on, "widget_action", function(ev: any, cx: any): boolean?
	if ev.widget ~= WIDGET_ID then
		return nil
	end
	active_cx = cx
	if ev.row == "open" then
		if ev.act == "panel" then
			open_panel(cx)
			return true
		elseif ev.act == "keepalive" then
			run_cli({ "keepalive" }, cx, "Keep-Alive heartbeat sent", 35000)
			return true
		elseif ev.act == "refresh" then
			run_cli({ "refresh" }, cx, "Refreshed Colab status", 30000)
			return true
		end
	end
	return nil
end)

tern.on("canvas_action", function(ev: any, cx: any): boolean
	if ev.title ~= panel.TITLE then
		return false
	end
	active_cx = cx
	local act = tostring(ev.act or "")
	if act == "close" then
		panel.close(cx, ev.pane)
		return true
	elseif act == "refresh" then
		panel.confirm_delete, panel.confirm_remove_acc = nil, nil
		run_cli({ "refresh" }, cx, nil, 30000)
		return true
	elseif act == "keepalive" then
		run_cli({ "keepalive" }, cx, "Keep-Alive heartbeat sent to all runtimes", 35000)
		return true
	elseif act == "import-agy" then
		run_cli({ "import-agy" }, cx, "Synced accounts from agy-colab-panel", 30000)
		return true
	elseif act == "oauth-login" then
		cx:toast("info", "Colab OAuth", "Opening browser for Google sign-in…")
		run_cli({ "oauth-login" }, cx, "Google Colab account connected", 190000)
		return true
	elseif act == "import-secret" then
		cx:prompt({
			placeholder = "Path to Google OAuth client_secret.json",
			icon = "key",
			action = "import",
		}):next(function(val: string?, _err: string?, fresh_cx: any?)
			if type(val) == "string" and val ~= "" then
				run_cli({ "import-client-secret", val }, fresh_cx or cx, "Imported OAuth client_secret.json", 15000)
			end
		end)
		return true
	elseif act == "sniper-stop" then
		run_cli({ "sniper-stop" }, cx, "Sniper stopped", 15000)
		return true
	elseif act == "sniper-acct" then
		pick_account(cx, "Select target account for Sniper / Create", function(acc_id: string, use_cx: any)
			panel.sniper_account_id = acc_id
			panel.show(use_cx, last_state, last_raw or "init", false)
		end)
		return true
	elseif act == "interval-custom" then
		local cur = tostring((last_state.config and last_state.config.interval_sec) or 30)
		cx:prompt({
			value = cur,
			placeholder = "Sniper poll interval in seconds (15–300)",
			icon = "clock",
			action = "save",
		}):next(function(val: string?, _err: string?, fresh_cx: any?)
			local n = tonumber(val or "")
			if n and n >= 15 and n <= 300 then
				run_cli({ "set-config", "interval_sec", tostring(math.floor(n)) }, fresh_cx or cx, "Sniper interval set to " .. tostring(math.floor(n)) .. "s", 15000)
			elseif val ~= nil then
				(fresh_cx or cx):toast("warn", "Colab", "Interval must be between 15 and 300 seconds")
			end
		end)
		return true
	elseif act == "proxy-detect" then
		cx:toast("info", "Colab Proxy", "Scanning local proxy ports & system settings…")
		run_cli({ "proxy-detect" }, cx, nil, 15000, function(res: any)
			local count = if type(res.candidates) == "table" then #res.candidates else 0
			cx:toast("info", "Colab Proxy", "Detected " .. tostring(count) .. " local proxy candidate(s)")
		end)
		return true
	elseif act == "proxy-test" then
		run_cli({ "proxy-test" }, cx, nil, 15000, function(res: any)
			if res.ok then
				cx:toast("info", "Colab Proxy OK", string.format("%s · %dms", tostring(res.mode or "direct"), tonumber(res.latency_ms) or 0))
			end
		end)
		return true
	elseif act == "proxy-set" then
		local cur = tostring((last_state.config and last_state.config.proxy_url) or "")
		cx:prompt({
			value = cur,
			placeholder = "Proxy URL (e.g. http://127.0.0.1:7897 or socks5://127.0.0.1:1080)",
			icon = "globe",
			action = "save",
		}):next(function(val: string?, _err: string?, fresh_cx: any?)
			if type(val) == "string" then
				run_cli({ "set-config", "proxy_url", val }, fresh_cx or cx, "Proxy URL updated", 15000)
			end
		end)
		return true
	elseif string.sub(act, 1, 4) == "tab:" then
		panel.tab = string.sub(act, 5)
		panel.confirm_delete, panel.confirm_remove_acc = nil, nil
		panel.show(cx, last_state, last_raw or "init", false)
		return true
	elseif string.sub(act, 1, 7) == "create:" then
		local spec_key = string.sub(act, 8)
		local parts = string.split(spec_key, ":")
		if #parts >= 3 then
			cx:toast("info", "Colab", "Creating runtime " .. spec_key .. "…")
			local cli_args = { "create-runtime", parts[1], parts[2], parts[3] }
			if type(panel.sniper_account_id) == "string" and panel.sniper_account_id ~= "" then
				table.insert(cli_args, panel.sniper_account_id)
			end
			run_cli(cli_args, cx, "Runtime created", 190000)
		end
		return true
	elseif string.sub(act, 1, 6) == "snipe:" then
		local spec_key = string.sub(act, 7)
		local parts = string.split(spec_key, ":")
		if #parts >= 3 then
			local cli_args = { "sniper-start", parts[1], parts[2], parts[3], "-" }
			if type(panel.sniper_account_id) == "string" and panel.sniper_account_id ~= "" then
				table.insert(cli_args, panel.sniper_account_id)
			end
			run_cli(cli_args, cx, "Sniper started", 20000)
		end
		return true
	elseif string.sub(act, 1, 8) == "copy-rt:" then
		local acc_id, rt_name = split_rt_key(string.sub(act, 9))
		local rt = find_runtime(last_state, acc_id, rt_name)
		if rt then
			local lines = {
				"Runtime: " .. tostring(rt.label or rt.accelerator or rt_name),
				"Name: " .. tostring(rt.name or ""),
			}
			if type(rt.account_email) == "string" and rt.account_email ~= "" then
				table.insert(lines, "Account: " .. rt.account_email)
			end
			if type(rt.region) == "string" and rt.region ~= "" then
				table.insert(lines, "Region: " .. rt.region)
			end
			if type(rt.proxy_url) == "string" and rt.proxy_url ~= "" then
				table.insert(lines, "Proxy: " .. rt.proxy_url)
			end
			cx:copy(table.concat(lines, "\n"))
			cx:toast("info", "Colab", "Copied runtime info to clipboard")
		end
		return true
	elseif string.sub(act, 1, 13) == "keepalive-rt:" then
		local acc_id, rt_name = split_rt_key(string.sub(act, 14))
		run_cli({ "keepalive", if acc_id ~= "" then acc_id else "-", rt_name }, cx, "Keep-Alive sent", 30000)
		return true
	elseif string.sub(act, 1, 7) == "switch:" then
		local acc_id = string.sub(act, 8)
		run_cli({ "switch-account", acc_id }, cx, "Switched Colab account", 30000)
		return true
	elseif string.sub(act, 1, 7) == "reauth:" then
		local acc_id = string.sub(act, 8)
		cx:toast("info", "Colab OAuth", "Opening browser to re-authorize " .. acc_id .. "…")
		run_cli({ "oauth-login", acc_id }, cx, "Re-authorized " .. acc_id, 190000)
		return true
	elseif string.sub(act, 1, 7) == "rename:" then
		local acc_id = string.sub(act, 8)
		cx:prompt({
			placeholder = "New label for " .. acc_id,
			icon = "pencil",
			action = "rename",
		}):next(function(val: string?, _err: string?, fresh_cx: any?)
			if type(val) == "string" and val ~= "" then
				run_cli({ "rename-account", acc_id, val }, fresh_cx or cx, "Renamed account to " .. val, 15000)
			end
		end)
		return true
	elseif string.sub(act, 1, 11) == "bind-oauth:" then
		local acc_id = string.sub(act, 12)
		cx:prompt({
			placeholder = "Path to client_secret.json for " .. acc_id,
			icon = "key",
			action = "bind",
		}):next(function(val: string?, _err: string?, fresh_cx: any?)
			if type(val) == "string" and val ~= "" then
				run_cli({ "import-client-secret", val, acc_id }, fresh_cx or cx, "Bound OAuth client to " .. acc_id, 15000)
			end
		end)
		return true
	elseif string.sub(act, 1, 11) == "remove-ask:" then
		panel.confirm_remove_acc = string.sub(act, 12)
		panel.show(cx, last_state, last_raw or "init", false)
		return true
	elseif string.sub(act, 1, 15) == "remove-confirm:" then
		local acc_id = string.sub(act, 16)
		panel.confirm_remove_acc = nil
		if panel.sniper_account_id == acc_id then
			panel.sniper_account_id = nil
		end
		run_cli({ "remove-account", acc_id }, cx, "Removed account " .. acc_id, 30000)
		return true
	elseif string.sub(act, 1, 11) == "delete-ask:" then
		panel.confirm_delete = string.sub(act, 12)
		panel.show(cx, last_state, last_raw or "init", false)
		return true
	elseif string.sub(act, 1, 15) == "delete-confirm:" then
		local acc_id, rt_name = split_rt_key(string.sub(act, 16))
		panel.confirm_delete = nil
		local cli_args = { "delete-runtime", rt_name }
		if acc_id ~= "" then
			table.insert(cli_args, acc_id)
		end
		run_cli(cli_args, cx, "Runtime deleted", 30000)
		return true
	elseif string.sub(act, 1, 14) == "keepalive-set:" then
		local val = string.sub(act, 15)
		run_cli({ "set-config", "keep_alive_enabled", val }, cx, "Keep-Alive updated", 15000)
		return true
	elseif string.sub(act, 1, 9) == "interval:" then
		local val = string.sub(act, 10)
		run_cli({ "set-config", "interval_sec", val }, cx, "Sniper interval set to " .. val .. "s", 15000)
		return true
	elseif string.sub(act, 1, 13) == "proxy-toggle:" then
		local val = string.sub(act, 14)
		run_cli({ "set-config", "proxy_enabled", val }, cx, "Proxy " .. (if val == "true" then "enabled" else "disabled"), 15000)
		return true
	elseif string.sub(act, 1, 12) == "proxy-apply:" then
		local url = string.sub(act, 13)
		run_cli({ "set-config", "proxy_url", url }, cx, nil, 15000, function()
			run_cli({ "set-config", "proxy_enabled", "true" }, cx, "Applied proxy " .. url, 15000)
		end)
		return true
	end
	return false
end)

tern.on("pane_closed", function(ev: any, _cx: any)
	if ev.pane == panel.pane then
		panel.pane, panel.signature = nil, nil
		panel.confirm_delete, panel.confirm_remove_acc = nil, nil
	end
end)

local function poll(cx: any?)
	if cx then
		active_cx = cx
	end
	read_state_now(cx or active_cx, false)
	tern.timer(POLL_MS, poll)
end

-- Bootstrap daemon once on plugin load and start state polling
tern.timer(500, function(cx: any?)
	if cx then
		active_cx = cx
	end
	run_cli({ "ensure-daemon" }, cx, nil, 15000)
	poll(cx)
end)
