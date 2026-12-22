local test = require("test")
local fs = require("fs")
local funcs = require("funcs")
local json = require("json")
local sql = require("sql")
local plan = require("plan")
local recipe = require("recipe")

local function write_report(payload)
    local volume, err = fs.get("app:report_fs")
    if err then error(tostring(err)) end
    local _, write_err = volume:writefile("report.json", json.encode(payload))
    if write_err then error(tostring(write_err)) end
end

local function with_db(work)
    local db, err = sql.get("app:db")
    if err then error(tostring(err)) end
    local result = work(db)
    db:release()
    return result
end

local function query(db, statement)
    local rows, err = db:query(statement)
    if err then error(tostring(err)) end
    return rows
end

-- One text per table that holds its columns, indexes and constraints.
local SCHEMA = {
    sqlite = [[SELECT tbl_name AS owner, type || ' ' || name || ' ' || COALESCE(sql, '') AS part FROM sqlite_master
        WHERE type IN ('table', 'index') ORDER BY tbl_name, type, name]],
    postgres = [[SELECT owner, part FROM (
            SELECT table_name AS owner, 'column ' || column_name || ' ' || udt_name || ' ' || is_nullable || ' ' ||
                COALESCE(column_default, '') || ' ' || COALESCE(character_maximum_length::text, '') AS part
            FROM information_schema.columns WHERE table_schema = current_schema()
            UNION ALL SELECT tablename, 'index ' || indexdef FROM pg_indexes WHERE schemaname = current_schema()
            UNION ALL SELECT relation.relname, 'constraint ' || item.conname || ' ' || pg_get_constraintdef(item.oid)
            FROM pg_constraint item JOIN pg_class relation ON relation.oid = item.conrelid
            WHERE item.connamespace = current_schema()::regnamespace
        ) parts ORDER BY owner, part]],
}

local function schema(db)
    local kind, err = db:type()
    if err then error(tostring(err)) end
    local tables = {}
    for _, row in ipairs(query(db, kind == sql.type.POSTGRES and SCHEMA.postgres or SCHEMA.sqlite)) do
        if row.owner ~= "_migrations" then tables[row.owner] = (tables[row.owner] or "") .. row.part .. "\n" end
    end
    return tables
end

local function migrate(id)
    local result, err = funcs.call(id, { database_id = "app:db", id = id, direction = "up" })
    if err then error(id .. ": " .. tostring(err)) end
    if not result or result.failed ~= 0 then
        error(id .. ": " .. tostring(result and (result.error or json.encode(result))))
    end
end

local function hook(name)
    if recipe[name] then with_db(recipe[name]) end
end

-- What a step did to the tables of the published version, for the rule that asks for a recipe.
local function report(id, before, after)
    local changed, any = {}, false
    for name, text in pairs(before) do
        if after[name] ~= text and plan.published_tables[name] then table.insert(changed, name) end
        if after[name] ~= text then any = true end
    end
    for name in pairs(after) do
        if before[name] == nil then any = true end
    end
    table.sort(changed)
    return { id = id, schema = any, changed = table.concat(changed, ",") }
end

local function define_tests()
    test.describe("database update from a published version", function()
        test.it(plan.phase, function()
            if plan.phase == "baseline" then
                for _, id in ipairs(plan.baseline) do migrate(id) end
                hook("seed")
                hook("check")
                local names = {}
                for name in pairs(with_db(schema)) do table.insert(names, name) end
                table.sort(names)
                write_report({ tables = names })
                return
            end
            local published = {}
            for _, name in ipairs(plan.tables) do published[name] = true end
            plan.published_tables = published
            local steps = {}
            for _, id in ipairs(plan.added) do
                if recipe.before and recipe.before[id] then with_db(recipe.before[id]) end
                local before = with_db(schema)
                migrate(id)
                table.insert(steps, report(id, before, with_db(schema)))
            end
            write_report({ steps = steps })
            hook("check")
            hook("upgraded")
            for _, id in ipairs(plan.added) do migrate(id) end
            hook("check")
            hook("upgraded")
        end)
    end)
end

return { run = test.run_cases(define_tests) }
