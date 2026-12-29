#!/usr/bin/env node
/**
 * Compatibility shim. The stdio MCP bridge now lives in bin/woodstack-mcp.mjs.
 * Existing setups that launch bin/waypoint-mcp.mjs keep working.
 */
import './woodstack-mcp.mjs'
