/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/** Main-process channel that reads another editor's state the sandboxed workbench can't. */
export const editorImportChannelName = 'idraEditorImport';

/**
 * Channel command: the stored recently opened list, as JSON, from the first of
 * the given `state.vscdb` paths that has one, or nothing.
 */
export const readRecentsCommand = 'readRecents';
