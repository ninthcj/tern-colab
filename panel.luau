--!strict
-- Native multi-tab Canvas panel for tern-colab (Overview, Sniper, Accounts, Settings).
local ui = tern.ui

local M = {}

local TITLE = "Colab"
local ROLE = "tern-colab.panel"
local DOCK_ROLE = "tern-colab.dock"
local METER_SHEET = "tern-colab-meters"

M.TITLE = TITLE
M.pane = nil :: number?
M.tab = "overview" :: string
M.confirm_delete = nil :: string?
M.confirm_remove_acc = nil :: string?
M.sniper_account_id = nil :: string?
M.signature = nil :: string?

local function fmt_num(v: any, decimals: number?): string
	if type(v) ~= "number" then
		return "—"
	end
	return string.format("%." .. tostring(decimals or 2) .. "f", v)
end

local function fmt_dur(sec: any): string
	if type(sec) ~= "number" or sec < 0 then
		return "—"
	end
	if sec < 60 then
		return string.format("%ds", math.floor(sec))
	elseif sec < 3600 then
		return string.format("%dm", math.floor(sec / 60))
	end
	local h = math.floor(sec / 3600)
	local m = math.floor((sec % 3600) / 60)
	return string.format("%dh %dm", h, m)
end

local function fmt_eta(balance: any, rate: any): string
	if type(balance) ~= "number" or type(rate) ~= "number" or rate <= 0 then
		return "Idle"
	end
	local hours = balance / rate
	if hours >= 48 then
		return string.format("~%.1fd left", hours / 24)
	end
	return string.format("~%.1fh left", hours)
end

local function fill_class(pct: number): string
	if pct >= 85 then
		return "tc-fill tc-fill-bad"
	elseif pct >= 65 then
		return "tc-fill tc-fill-warn"
	end
	return "tc-fill tc-fill-ok"
end

local function meter_node(id: string, label: string, value_text: string, pct: number, css_rules: { string }): any
	local clamped = math.max(2, math.min(100, math.floor(pct + 0.5)))
	table.insert(css_rules, string.format("[data-role='%s'] [data-meter='%s'] { width: %d%%; }", ROLE, id, clamped))
	return ui.el("div", { class = "tc-meter-item" }, {
		ui.el("div", { class = "tc-meter-head" }, {
			ui.el("span", { class = "tc-micro", text = label }),
			ui.el("span", { class = "tc-sub", text = value_text }),
		}),
		ui.el("div", { class = "tc-track" }, {
			ui.el("div", { class = fill_class(pct), attrs = { ["data-meter"] = id } }),
		}),
	})
end

local function tab_button(id: string, label: string, icon: string): any
	local active = M.tab == id
	return ui.button(label, {
		icon = icon,
		variant = if active then "primary" else "quiet",
		actions = { click = "tab:" .. id },
	})
end

local function resolve_sniper_account_label(state: any): string
	local accounts = state.accounts or {}
	local target_id = M.sniper_account_id
	if type(target_id) == "string" and target_id ~= "" then
		for _, a in ipairs(accounts) do
			if tostring(a.id or "") == target_id then
				return tostring(a.label or a.email or target_id)
			end
		end
	end
	local active = state.active_account
	if active then
		return tostring(active.label or active.email or "Active")
	end
	return "None"
end

local function render_overview(state: any, css_rules: { string }): { any }
	local out: { any } = {}
	local acc = state.active_account
	if acc == nil then
		table.insert(out, ui.el("div", { class = "tc-empty" }, {
			ui.el("div", { class = "tc-row-title", text = "No Google Colab account connected" }),
			ui.el("div", { class = "tc-sub", text = "Sign in with Google OAuth or import your existing agy-colab-panel session." }),
			ui.el("div", { class = "tc-actions" }, {
				ui.button("Import from agy-colab-panel", { icon = "download", variant = "primary", actions = { click = "import-agy" } }),
				ui.button("Sign in with Google", { icon = "log-in", variant = "quiet", actions = { click = "oauth-login" } }),
			}),
		}))
		return out
	end

	local ccu = state.ccu or {}
	local accounts = state.accounts or {}
	local multi_acc = #accounts > 1
	local balance = if multi_acc and type(state.total_balance) == "number" then state.total_balance else ccu.balance
	local rate = if multi_acc and type(state.total_hourly_rate) == "number" then state.total_hourly_rate else ccu.hourly_rate
	local runtimes = state.all_runtimes or state.runtimes or {}
	local ka = state.keep_alive or {}
	local sniper = state.sniper or {}

	local cu_sub = if type(rate) == "number" and rate > 0
		then fmt_num(rate, 2) .. " CU/h · " .. fmt_eta(balance, rate)
		else "0.00 CU/h · Idle"
	if multi_acc and type(ccu.balance) == "number" then
		cu_sub ..= " · Active " .. fmt_num(ccu.balance, 1)
	end

	local ka_sub = if #runtimes > 0 then "Live telemetry every 15s" else "Standby"
	if type(ka.last_ws_summary) == "string" and ka.last_ws_summary ~= "" then
		ka_sub = "WS: " .. ka.last_ws_summary
	elseif type(ka.runs) == "number" and ka.runs > 0 then
		ka_sub = "KA runs: " .. tostring(ka.runs)
	end

	local sniper_big = if sniper.running
		then (if type(sniper.backoff_sec) == "number" and sniper.backoff_sec > 0 then "Backoff" else "Active")
		else "Idle"
	local sniper_unit = if sniper.running
		then (if type(sniper.backoff_sec) == "number" and sniper.backoff_sec > 0
			then tostring(sniper.backoff_sec) .. "s"
			else "#" .. tostring(sniper.attempts or 0))
		else ""

	table.insert(out, ui.el("div", { class = "tc-wells" }, {
		ui.el("div", { class = "tc-well" }, {
			ui.el("div", { class = "tc-micro", text = if multi_acc then "Total Compute Units (" .. tostring(#accounts) .. ")" else "Compute Units" }),
			ui.el("div", { class = "tc-metric-row" }, {
				ui.el("span", { class = "tc-big", text = if type(balance) == "number" then fmt_num(balance, 2) else "—" }),
				ui.el("span", { class = "tc-unit", text = "CU" }),
			}),
			ui.el("div", { class = "tc-sub", text = cu_sub }),
		}),
		ui.el("div", { class = "tc-well" }, {
			ui.el("div", { class = "tc-micro", text = "Active Runtimes" }),
			ui.el("div", { class = "tc-metric-row" }, {
				ui.el("span", { class = "tc-big", text = tostring(#runtimes) }),
				ui.el("span", { class = "tc-unit", text = if ka.enabled then "KA ON" else "KA OFF" }),
			}),
			ui.el("div", { class = "tc-sub", text = ka_sub }),
		}),
		ui.el("div", { class = "tc-well" }, {
			ui.el("div", { class = "tc-micro", text = "Sniper Queue" }),
			ui.el("div", { class = "tc-metric-row" }, {
				ui.el("span", { class = "tc-big", text = sniper_big }),
				ui.el("span", { class = "tc-unit", text = sniper_unit }),
			}),
			ui.el("div", { class = "tc-sub", text = tostring(sniper.status_text or "Idle") }),
		}),
	}))

	local rt_section: { any } = {
		ui.el("div", { class = "tc-section-head" }, {
			ui.el("span", { class = "tc-micro", text = "Active Runtimes (" .. tostring(#runtimes) .. ")" }),
		}),
	}
	if #runtimes == 0 then
		table.insert(rt_section, ui.el("div", { class = "tc-row" }, {
			ui.el("div", { class = "tc-row-main" }, {
				ui.el("div", { class = "tc-row-title", text = "No active runtimes" }),
				ui.el("div", { class = "tc-sub", text = "Switch to Sniper to create or queue a GPU/TPU, or click Refresh." }),
			}),
			ui.el("div", { class = "tc-actions" }, {
				ui.button("Open Sniper", { icon = "crosshair", variant = "quiet", actions = { click = "tab:sniper" } }),
			}),
		}))
	else
		for idx, rt in ipairs(runtimes) do
			local name = tostring(rt.name or "")
			local acc_id = tostring(rt.account_id or (acc and acc.id) or "")
			local rt_key = acc_id .. "|" .. name
			local short_id = string.match(name, "([^/]+)$") or name
			local rate_str = if type(rt.cu_per_hour) == "number" then fmt_num(rt.cu_per_hour, 2) .. " CU/h" else "rate n/a"
			local confirming = M.confirm_delete == rt_key
			local m = rt.metrics

			local title_nodes: { any } = {
				ui.el("span", { class = "tc-row-title", text = tostring(rt.label or rt.accelerator or "Runtime") .. " · " .. tostring(rt.state or "RUNNING") }),
			}
			if type(rt.account_label) == "string" and rt.account_label ~= "" and multi_acc then
				table.insert(title_nodes, ui.el("span", { class = "tc-badge tc-badge-accent", text = rt.account_label }))
			end
			if type(rt.region) == "string" and rt.region ~= "" then
				table.insert(title_nodes, ui.el("span", { class = "tc-badge", text = rt.region }))
			end
			if type(m) == "table" and type(m.busy_kernels) == "number" and m.busy_kernels > 0 then
				table.insert(title_nodes, ui.el("span", { class = "tc-badge tc-badge-ok", text = "BUSY " .. tostring(m.busy_kernels) }))
			end
			if type(m) == "table" and type(m.idle_remaining_sec) == "number" then
				local rem = m.idle_remaining_sec
				local badge_cls = if rem < 900 then "tc-badge tc-badge-warn" else "tc-badge"
				table.insert(title_nodes, ui.el("span", { class = badge_cls, text = "TTL " .. fmt_dur(rem) }))
			end

			local activity_parts: { string } = { short_id, rate_str }
			if type(m) == "table" then
				if type(m.uptime_sec) == "number" then
					table.insert(activity_parts, "up " .. fmt_dur(m.uptime_sec))
				end
				if type(m.kernels) == "number" then
					table.insert(activity_parts, tostring(m.kernels) .. " kernel" .. (if m.kernels == 1 then "" else "s"))
				end
				if type(m.idle_sec) == "number" then
					if m.idle_sec <= 30 then
						table.insert(activity_parts, "active now")
					else
						table.insert(activity_parts, "idle " .. fmt_dur(m.idle_sec))
					end
				end
			end

			local card_children: { any } = {
				ui.el("div", { class = "tc-rt-top" }, {
					ui.el("div", { class = "tc-row-main" }, {
						ui.el("div", { class = "tc-title-row" }, title_nodes),
						ui.el("div", { class = "tc-sub", text = table.concat(activity_parts, " · ") }),
					}),
					ui.el("div", { class = "tc-actions tc-actions-wrap" }, {
						ui.button("Copy", { icon = "copy", variant = "quiet", actions = { click = "copy-rt:" .. rt_key } }),
						ui.button("Keep-Alive", { icon = "heart-pulse", variant = "quiet", actions = { click = "keepalive-rt:" .. rt_key } }),
						ui.button(if confirming then "Confirm Delete" else "Delete", {
							icon = "trash",
							variant = if confirming then "danger" else "quiet",
							actions = { click = (if confirming then "delete-confirm:" else "delete-ask:") .. rt_key },
						}),
					}),
				}),
			}

			if type(m) == "table" then
				local hw_parts: { string } = {}
				if type(m.cpu_model) == "string" and m.cpu_model ~= "" then
					table.insert(hw_parts, m.cpu_model)
				end
				if type(m.cpu_cores) == "number" then
					table.insert(hw_parts, tostring(m.cpu_cores) .. " CPU")
				end
				if type(m.python) == "string" and m.python ~= "" then
					table.insert(hw_parts, "Python " .. m.python)
				end
				if type(m.gpus) == "table" then
					for _, g in ipairs(m.gpus) do
						local g_desc = tostring(g.name or "GPU")
						if type(g.driver) == "string" and g.driver ~= "" then
							g_desc ..= " (drv " .. g.driver .. ")"
						end
						if type(g.temp_c) == "number" then
							g_desc ..= string.format(" · %.0f°C", g.temp_c)
						end
						if type(g.power_w) == "number" and type(g.power_cap_w) == "number" then
							g_desc ..= string.format(" · %.0f/%.0fW", g.power_w, g.power_cap_w)
						end
						table.insert(hw_parts, g_desc)
					end
				end
				if #hw_parts > 0 then
					table.insert(card_children, ui.el("div", { class = "tc-sub", text = table.concat(hw_parts, " · ") }))
				end

				local meter_nodes: { any } = {}
				if type(m.cpu_pct) == "number" then
					local cpu_val = string.format("%.1f%%", m.cpu_pct)
					if type(m.load) == "table" and #m.load >= 3 then
						cpu_val ..= string.format(" · load %.2f / %.2f / %.2f", m.load[1], m.load[2], m.load[3])
					end
					table.insert(meter_nodes, meter_node("cpu-" .. tostring(idx), "CPU", cpu_val, m.cpu_pct, css_rules))
				end
				if type(m.gpus) == "table" then
					for g_idx, g in ipairs(m.gpus) do
						local g_name = tostring(g.name or "GPU")
						if type(g.mem_pct) == "number" then
							local g_val = string.format("%.1f / %.1f GB (%.0f%%)", g.mem_used_gb or 0, g.mem_total_gb or 0, g.mem_pct)
							if type(g.util_pct) == "number" then
								g_val ..= string.format(" · util %d%%", g.util_pct)
							end
							table.insert(meter_nodes, meter_node("gpu-" .. tostring(idx) .. "-" .. tostring(g_idx), g_name .. " VRAM", g_val, g.mem_pct, css_rules))
						elseif type(g.util_pct) == "number" then
							table.insert(meter_nodes, meter_node("gpu-" .. tostring(idx) .. "-" .. tostring(g_idx), g_name .. " Util", string.format("%d%%", g.util_pct), g.util_pct, css_rules))
						end
					end
				end
				if type(m.ram) == "table" and type(m.ram.pct) == "number" then
					local r_val = string.format("%.2f / %.1f GB (%.1f%%)", m.ram.used_gb or 0, m.ram.total_gb or 0, m.ram.pct)
					table.insert(meter_nodes, meter_node("ram-" .. tostring(idx), "RAM", r_val, m.ram.pct, css_rules))
				end
				if type(m.disk) == "table" and type(m.disk.pct) == "number" then
					local d_val = string.format("%.1f / %.0f GB (%.1f%%)", m.disk.used_gb or 0, m.disk.total_gb or 0, m.disk.pct)
					table.insert(meter_nodes, meter_node("disk-" .. tostring(idx), "Disk", d_val, m.disk.pct, css_rules))
				end
				if #meter_nodes > 0 then
					table.insert(card_children, ui.el("div", { class = "tc-meters" }, meter_nodes))
				end
			end

			table.insert(rt_section, ui.el("div", { class = "tc-rt-card", key = "rt-" .. rt_key }, card_children))
		end
	end
	table.insert(out, ui.el("div", { class = "tc-section" }, rt_section))
	return out
end

local function render_sniper(state: any): { any }
	local out: { any } = {}
	local sniper = state.sniper or {}
	local accounts = state.accounts or {}
	local target_label = resolve_sniper_account_label(state)
	local specs = state.specs or {}
	if type(M.sniper_account_id) == "string" and M.sniper_account_id ~= "" then
		for _, a in ipairs(accounts) do
			if tostring(a.id or "") == M.sniper_account_id and type(a.specs) == "table" and #a.specs > 0 then
				specs = a.specs
				break
			end
		end
	end

	local status_actions: { any } = {}
	if #accounts > 1 then
		table.insert(status_actions, ui.button("Account: " .. target_label, {
			icon = "user",
			variant = "quiet",
			actions = { click = "sniper-acct" },
		}))
	end
	if sniper.running then
		table.insert(status_actions, ui.button("Stop Sniper", { icon = "square", variant = "danger", actions = { click = "sniper-stop" } }))
	end

	local status_sub = "Account " .. (if sniper.running and sniper.account_label ~= "" then tostring(sniper.account_label) else target_label)
		.. " · Interval " .. tostring(sniper.interval_sec or 30) .. "s · Attempts " .. tostring(sniper.attempts or 0)
	if type(sniper.backoff_sec) == "number" and sniper.backoff_sec > 0 then
		status_sub ..= " · Backoff " .. tostring(sniper.backoff_sec) .. "s"
	end

	table.insert(out, ui.el("div", { class = "tc-row" }, {
		ui.el("div", { class = "tc-row-main" }, {
			ui.el("div", { class = "tc-row-title", text = "Queue: " .. tostring(sniper.status_text or "Idle") }),
			ui.el("div", { class = "tc-sub", text = status_sub }),
		}),
		ui.el("div", { class = "tc-actions tc-actions-wrap" }, status_actions),
	}))

	local spec_rows: { any } = {
		ui.el("div", { class = "tc-section-head" }, {
			ui.el("span", { class = "tc-micro", text = "Available Specs (" .. tostring(#specs) .. ")" }),
		}),
	}
	if #specs == 0 then
		table.insert(spec_rows, ui.el("div", { class = "tc-row" }, {
			ui.el("div", { class = "tc-row-main" }, {
				ui.el("div", { class = "tc-row-title", text = "No specs loaded" }),
				ui.el("div", { class = "tc-sub", text = "Click Refresh to fetch eligible specs from Colab." }),
			}),
		}))
	else
		for _, sp in ipairs(specs) do
			local key = tostring(sp.key or (tostring(sp.variant) .. ":" .. tostring(sp.accelerator) .. ":" .. tostring(sp.shape)))
			local is_target = sniper.running and sniper.target and sniper.target.key == key
			local eligible = sp.eligible ~= false
			local row_actions: { any } = {}
			if eligible then
				table.insert(row_actions, ui.button("Create", {
					icon = "play",
					variant = "quiet",
					actions = { click = "create:" .. key },
				}))
				table.insert(row_actions, ui.button(if is_target then "Sniping…" else "Snipe", {
					icon = "crosshair",
					variant = if is_target then "primary" else "quiet",
					actions = { click = "snipe:" .. key },
				}))
			else
				table.insert(row_actions, ui.el("span", { class = "tc-badge", text = "Ineligible" }))
			end
			table.insert(spec_rows, ui.el("div", { class = "tc-row", key = "sp-" .. key }, {
				ui.el("div", { class = "tc-row-main" }, {
					ui.el("div", { class = "tc-row-title", text = tostring(sp.label or key) }),
					ui.el("div", { class = "tc-sub", text = tostring(sp.variant or "") .. " · " .. (if eligible then "Eligible" else "Not eligible") }),
				}),
				ui.el("div", { class = "tc-actions" }, row_actions),
			}))
		end
	end
	table.insert(out, ui.el("div", { class = "tc-section" }, spec_rows))

	local logs = sniper.logs or {}
	if #logs > 0 then
		local log_nodes: { any } = {}
		for _, entry in ipairs(logs) do
			local lvl = tostring(entry.level or "info")
			local cls = if lvl == "ok" then "tc-log-ok" elseif lvl == "warn" then "tc-log-warn" else ""
			table.insert(log_nodes, ui.el("div", {
				class = cls,
				text = "[" .. tostring(entry.time or "") .. "] " .. tostring(entry.message or ""),
			}))
		end
		table.insert(out, ui.el("div", { class = "tc-section" }, {
			ui.el("div", { class = "tc-section-head" }, {
				ui.el("span", { class = "tc-micro", text = "Queue Logs (" .. tostring(#logs) .. ")" }),
			}),
			ui.el("div", { class = "tc-logs" }, log_nodes),
		}))
	end
	return out
end

local function render_accounts(state: any): { any }
	local out: { any } = {}
	local accounts = state.accounts or {}

	table.insert(out, ui.el("div", { class = "tc-actions tc-actions-wrap" }, {
		ui.button("Add Account (Google OAuth)", { icon = "log-in", variant = "primary", actions = { click = "oauth-login" } }),
		ui.button("Import from agy-colab-panel", { icon = "download", variant = "quiet", actions = { click = "import-agy" } }),
		ui.button("Import client_secret.json", { icon = "key", variant = "quiet", actions = { click = "import-secret" } }),
	}))

	if #accounts > 1 and type(state.total_balance) == "number" then
		local total_rts = #(state.all_runtimes or {})
		table.insert(out, ui.el("div", { class = "tc-row" }, {
			ui.el("div", { class = "tc-row-main" }, {
				ui.el("div", { class = "tc-row-title", text = "All Accounts Summary (" .. tostring(#accounts) .. ")" }),
				ui.el("div", {
					class = "tc-sub",
					text = "Total " .. fmt_num(state.total_balance, 2) .. " CU · "
						.. fmt_num(state.total_hourly_rate or 0, 2) .. " CU/h · "
						.. tostring(total_rts) .. " active runtime" .. (if total_rts == 1 then "" else "s"),
				}),
			}),
		}))
	end

	local rows: { any } = {
		ui.el("div", { class = "tc-section-head" }, {
			ui.el("span", { class = "tc-micro", text = "Connected Accounts (" .. tostring(#accounts) .. ")" }),
		}),
	}
	for _, acc in ipairs(accounts) do
		local id = tostring(acc.id or "")
		local is_active = acc.active == true
		local confirming_rm = M.confirm_remove_acc == id

		local title_nodes: { any } = {
			ui.el("span", { class = "tc-row-title", text = tostring(acc.label or id) }),
		}
		if is_active then
			table.insert(title_nodes, ui.el("span", { class = "tc-badge tc-badge-ok", text = "Active" }))
		end
		if type(acc.tier) == "string" and acc.tier ~= "" and acc.tier ~= "NONE" then
			table.insert(title_nodes, ui.el("span", { class = "tc-badge tc-badge-accent", text = acc.tier }))
		end
		if acc.has_custom_oauth == true then
			table.insert(title_nodes, ui.el("span", { class = "tc-badge", text = "Custom OAuth" }))
		end

		local meta: { string } = { tostring(acc.email or id) }
		if type(acc.balance) == "number" then
			table.insert(meta, fmt_num(acc.balance, 2) .. " CU")
		end
		if type(acc.hourly_rate) == "number" and acc.hourly_rate > 0 then
			table.insert(meta, fmt_num(acc.hourly_rate, 2) .. " CU/h")
		end
		if type(acc.active_runtimes) == "number" and acc.active_runtimes > 0 then
			table.insert(meta, tostring(acc.active_runtimes) .. " RT")
		end
		table.insert(meta, if acc.usable then "Token valid" else "Needs sign-in")

		local main_children: { any } = {
			ui.el("div", { class = "tc-title-row" }, title_nodes),
			ui.el("div", { class = "tc-sub", text = table.concat(meta, " · ") }),
		}
		if type(acc.error) == "string" and acc.error ~= "" then
			table.insert(main_children, ui.el("div", { class = "tc-sub tc-log-warn", text = "Error: " .. acc.error }))
		end

		local acc_actions: { any } = {}
		if not is_active then
			table.insert(acc_actions, ui.button("Switch", { icon = "arrow-right", variant = "primary", actions = { click = "switch:" .. id } }))
		end
		table.insert(acc_actions, ui.button("Re-auth", { icon = "refresh-cw", variant = "quiet", actions = { click = "reauth:" .. id } }))
		table.insert(acc_actions, ui.button("Rename", { icon = "pencil", variant = "quiet", actions = { click = "rename:" .. id } }))
		table.insert(acc_actions, ui.button("OAuth JSON", { icon = "key", variant = "quiet", actions = { click = "bind-oauth:" .. id } }))
		table.insert(acc_actions, ui.button(if confirming_rm then "Confirm Remove" else "Remove", {
			icon = "trash",
			variant = if confirming_rm then "danger" else "quiet",
			actions = { click = (if confirming_rm then "remove-confirm:" else "remove-ask:") .. id },
		}))

		table.insert(rows, ui.el("div", { class = "tc-rt-card", key = "acc-" .. id }, {
			ui.el("div", { class = "tc-rt-top" }, {
				ui.el("div", { class = "tc-row-main" }, main_children),
				ui.el("div", { class = "tc-actions tc-actions-wrap" }, acc_actions),
			}),
		}))
	end
	table.insert(out, ui.el("div", { class = "tc-section" }, rows))
	return out
end

local function render_settings(state: any): { any }
	local cfg = state.config or {}
	local ka = state.keep_alive or {}
	local proxy = state.proxy or {}
	local ka_on = cfg.keep_alive_enabled == true
	local interval = tonumber(cfg.interval_sec) or 30
	local has_client = cfg.has_oauth_client == true
	local proxy_on = cfg.proxy_enabled == true

	local interval_btns: { any } = {}
	for _, sec in ipairs({ 15, 30, 60, 120 }) do
		table.insert(interval_btns, ui.button(tostring(sec) .. "s", {
			variant = if interval == sec then "primary" else "quiet",
			actions = { click = "interval:" .. tostring(sec) },
		}))
	end
	table.insert(interval_btns, ui.button("Custom…", {
		variant = if interval ~= 15 and interval ~= 30 and interval ~= 60 and interval ~= 120 then "primary" else "quiet",
		actions = { click = "interval-custom" },
	}))

	local ka_desc = "WebSocket heartbeat every 4m across all accounts (resets 90m idle timer)."
	if type(ka.runs) == "number" and ka.runs > 0 then
		ka_desc ..= " Runs: " .. tostring(ka.runs)
		if type(ka.last_ws_summary) == "string" and ka.last_ws_summary ~= "" then
			ka_desc ..= " · " .. ka.last_ws_summary
		end
	end

	local eff_mode = tostring(proxy.effective_mode or "direct")
	local eff_url = tostring(proxy.effective_display_url or "")
	local proxy_badge_cls = if eff_mode == "direct" then "tc-badge" else "tc-badge tc-badge-ok"
	local proxy_status_sub = if proxy.backed_off == true
		then "Backed off to external " .. tostring(proxy.backoff_source or "proxy") .. ": " .. tostring(proxy.external_display_url or eff_url)
		elseif eff_url ~= "" then "Active via " .. eff_mode .. ": " .. eff_url
		else "Direct connection (no proxy active)"

	local proxy_rows: { any } = {
		ui.el("div", { class = "tc-section-head" }, {
			ui.el("span", { class = "tc-micro", text = "No-TUN Proxy Engine" }),
			ui.el("span", { class = proxy_badge_cls, text = string.upper(eff_mode) }),
		}),
		ui.el("div", { class = "tc-row" }, {
			ui.el("div", { class = "tc-row-main" }, {
				ui.el("div", { class = "tc-row-title", text = "Built-in Proxy (" .. (if cfg.proxy_url and cfg.proxy_url ~= "" then tostring(cfg.proxy_url) else "not configured") .. ")" }),
				ui.el("div", { class = "tc-sub", text = proxy_status_sub }),
			}),
			ui.el("div", { class = "tc-actions tc-actions-wrap" }, {
				ui.button(if proxy_on then "Enabled" else "Disabled", {
					icon = "globe",
					variant = if proxy_on then "primary" else "quiet",
					actions = { click = if proxy_on then "proxy-toggle:false" else "proxy-toggle:true" },
				}),
				ui.button("Set URL", { icon = "pencil", variant = "quiet", actions = { click = "proxy-set" } }),
				ui.button("Auto-Detect", { icon = "search", variant = "quiet", actions = { click = "proxy-detect" } }),
				ui.button("Test", { icon = "activity", variant = "quiet", actions = { click = "proxy-test" } }),
			}),
		}),
	}

	if type(proxy.last_test) == "table" then
		local t = proxy.last_test
		local ok = t.ok == true
		local t_text = if ok
			then string.format("Reachable (%s) · %dms", tostring(t.mode or "direct"), tonumber(t.latency_ms) or 0)
			else "Failed: " .. tostring(t.error or "unreachable")
		table.insert(proxy_rows, ui.el("div", { class = "tc-row" }, {
			ui.el("div", { class = "tc-row-main" }, {
				ui.el("div", { class = "tc-row-title", text = "Last Connectivity Test" }),
				ui.el("div", { class = if ok then "tc-sub tc-log-ok" else "tc-sub tc-log-warn", text = t_text }),
			}),
			ui.el("span", { class = if ok then "tc-badge tc-badge-ok" else "tc-badge tc-badge-bad", text = if ok then "OK" else "FAIL" }),
		}))
	end

	if type(proxy.last_detect) == "table" and type(proxy.last_detect.candidates) == "table" and #proxy.last_detect.candidates > 0 then
		for _, cand in ipairs(proxy.last_detect.candidates) do
			local raw_url = tostring(cand.url or "")
			local disp_url = tostring(cand.display_url or raw_url)
			table.insert(proxy_rows, ui.el("div", { class = "tc-row", key = "px-" .. raw_url }, {
				ui.el("div", { class = "tc-row-main" }, {
					ui.el("div", { class = "tc-row-title", text = disp_url }),
					ui.el("div", {
						class = "tc-sub",
						text = "Source: " .. tostring(cand.source or "port") .. " · " .. tostring(cand.latencyMs or 0) .. "ms"
							.. (if cand.verified then " · Verified" else " · Auth needed"),
					}),
				}),
				ui.el("div", { class = "tc-actions" }, {
					ui.button("Apply", { icon = "check", variant = "quiet", actions = { click = "proxy-apply:" .. raw_url } }),
				}),
			}))
		end
	end

	local oauth_sub = if has_client
		then "Configured" .. (if type(cfg.quota_project_id) == "string" and cfg.quota_project_id ~= "" then " (project: " .. cfg.quota_project_id .. ")" else "") .. " — ready for Google OAuth sign-in."
		else "Import a Google Desktop OAuth client_secret.json or sync from agy-colab-panel."

	return {
		ui.el("div", { class = "tc-section" }, {
			ui.el("div", { class = "tc-section-head" }, {
				ui.el("span", { class = "tc-micro", text = "Runtime & Queue Settings" }),
			}),
			ui.el("div", { class = "tc-row" }, {
				ui.el("div", { class = "tc-row-main" }, {
					ui.el("div", { class = "tc-row-title", text = "Background Keep-Alive" }),
					ui.el("div", { class = "tc-sub", text = ka_desc }),
				}),
				ui.el("div", { class = "tc-actions tc-actions-wrap" }, {
					ui.button(if ka_on then "Enabled" else "Disabled", {
						icon = "heart-pulse",
						variant = if ka_on then "primary" else "quiet",
						actions = { click = if ka_on then "keepalive-set:false" else "keepalive-set:true" },
					}),
					ui.button("Trigger All", { icon = "zap", variant = "quiet", actions = { click = "keepalive" } }),
				}),
			}),
			ui.el("div", { class = "tc-row" }, {
				ui.el("div", { class = "tc-row-main" }, {
					ui.el("div", { class = "tc-row-title", text = "Sniper Poll Interval (" .. tostring(interval) .. "s)" }),
					ui.el("div", { class = "tc-sub", text = "Delay between allocation retries (auto exponential backoff on 429)." }),
				}),
				ui.el("div", { class = "tc-actions tc-actions-wrap" }, interval_btns),
			}),
		}),
		ui.el("div", { class = "tc-section" }, proxy_rows),
		ui.el("div", { class = "tc-section" }, {
			ui.el("div", { class = "tc-section-head" }, {
				ui.el("span", { class = "tc-micro", text = "OAuth Client" }),
				ui.el("span", {
					class = if has_client then "tc-badge tc-badge-ok" else "tc-badge tc-badge-warn",
					text = if has_client then "Ready" else "Not set",
				}),
			}),
			ui.el("div", { class = "tc-row" }, {
				ui.el("div", { class = "tc-row-main" }, {
					ui.el("div", { class = "tc-row-title", text = "Google Desktop OAuth Credentials" }),
					ui.el("div", { class = "tc-sub", text = oauth_sub }),
				}),
				ui.el("div", { class = "tc-actions tc-actions-wrap" }, {
					ui.button("Import JSON", { icon = "key", variant = "quiet", actions = { click = "import-secret" } }),
					ui.button("Sync AGY", { icon = "download", variant = "quiet", actions = { click = "import-agy" } }),
				}),
			}),
		}),
	}
end

local function build_view(state: any): (any, string)
	local acc = state.active_account
	local tier = tostring(state.tier or "NONE")
	local sniper = state.sniper or {}
	local children: { any } = {}
	local css_rules: { string } = {}

	local header_children: { any } = {
		ui.el("span", { class = "tc-swatch" }),
		ui.el("span", { class = "tc-title", text = "Google Colab" }),
	}
	if tier ~= "" and tier ~= "NONE" then
		table.insert(header_children, ui.el("span", { class = "tc-badge tc-badge-ok", text = tier }))
	end
	if sniper.running then
		table.insert(header_children, ui.el("span", { class = "tc-badge tc-badge-warn", text = "SNIPING" }))
	end
	if state.refreshing then
		table.insert(header_children, ui.el("span", { class = "tc-badge", text = "Syncing…" }))
	end
	table.insert(header_children, ui.el("span", {
		class = "tc-acct-email",
		text = if acc then tostring(acc.email or acc.label) else "Disconnected",
	}))

	table.insert(children, ui.el("div", { class = "tc-header" }, header_children))

	table.insert(children, ui.el("div", { class = "tc-tabs" }, {
		tab_button("overview", "Overview", "gauge"),
		tab_button("sniper", "Sniper", "crosshair"),
		tab_button("accounts", "Accounts", "users"),
		tab_button("settings", "Settings", "sliders"),
	}))

	if type(state.error) == "string" and state.error ~= "" then
		table.insert(children, ui.el("div", { class = "tc-error", text = state.error }))
	end

	local body_nodes: { any }
	if M.tab == "sniper" then
		body_nodes = render_sniper(state)
	elseif M.tab == "accounts" then
		body_nodes = render_accounts(state)
	elseif M.tab == "settings" then
		body_nodes = render_settings(state)
	else
		body_nodes = render_overview(state, css_rules)
	end
	for _, node in ipairs(body_nodes) do
		table.insert(children, node)
	end

	return ui.el("div", { role = ROLE }, children), table.concat(css_rules, "\n")
end

local function build_dock(): any
	return ui.el("div", { role = DOCK_ROLE }, {
		ui.button("Refresh", { icon = "refresh-cw", variant = "quiet", actions = { click = "refresh" } }),
		ui.button("Keep-Alive", { icon = "heart-pulse", variant = "quiet", actions = { click = "keepalive" } }),
		ui.button("Close", { variant = "quiet", actions = { click = "close" } }),
	})
end

function M.restore(cx: any)
	M.pane, M.signature = nil, nil
	for _, info in cx.canvas:list() do
		if info.owner == tern.plugin.id and info.title == TITLE then
			M.pane = info.pane
			return
		end
	end
end

function M.show(cx: any, state: any, signature: string, open: boolean)
	local sig = M.tab
		.. "|" .. tostring(M.confirm_delete or "")
		.. "|" .. tostring(M.confirm_remove_acc or "")
		.. "|" .. tostring(M.sniper_account_id or "")
		.. "|" .. signature
	if not open and (M.pane == nil or M.signature == sig) then
		return
	end
	local view, meter_css = build_view(state)
	tern.css(METER_SHEET, meter_css)
	local dock = build_dock()
	if M.pane then
		local ok = pcall(function()
			cx.canvas:set(M.pane :: number, { view = view, dock = dock })
			if open then
				cx.layout:focus(M.pane :: number)
			end
		end)
		if ok then
			M.signature = sig
			return
		end
		M.pane, M.signature = nil, nil
	end
	if not open then
		return
	end
	local pane, err = cx.canvas:open({
		title = TITLE,
		about = "Google Colab GPU/CU monitor, multi-account telemetry, WS keep-alive, proxy engine, and sniper panel.",
		view = view,
		dock = dock,
		how = "glimpse",
	})
	if pane then
		M.pane, M.signature = pane, sig
		cx.layout:focus(pane)
	else
		cx:toast("error", "Colab panel failed to open", tostring(err))
	end
end

function M.close(cx: any, pane: number)
	cx.layout:close(pane)
	M.pane, M.signature = nil, nil
	M.confirm_delete, M.confirm_remove_acc = nil, nil
end

return M
