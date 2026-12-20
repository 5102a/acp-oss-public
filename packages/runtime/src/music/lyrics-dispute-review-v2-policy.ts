import assert from 'node:assert/strict';
import {LyricsDisputePolicyV2,LYRICS_DISPUTE_CURRENT_MODEL_V2} from '@acp/contract/music';
/**
 * Validates an operator-installed v2 dispute policy against structural and model execution rules.
 * Public builds ship no pinned production project/song/material scopes; deployments install explicit
 * policies through their local operator configuration file.
 */
export function validateLyricsDisputePolicyV2(raw:unknown):LyricsDisputePolicyV2{
 const p=LyricsDisputePolicyV2.parse(raw);
 if(p.execution_enabled)assert.equal(p.native_model,LYRICS_DISPUTE_CURRENT_MODEL_V2,'A policy pinned to a historical model can be read and verified but never executes a new model call');
 if(p.replacement_composite)assert.notEqual(p.replacement_composite.observation_id,p.prior_composite.observation_id,'Replacement must be a distinct real Chinese P02 composite');
 return p;
}
