/**
 * A small invented snapshot for the data-free tests.
 *
 * Everything here is made up for the tests: no game text. It has just
 * enough structure to exercise every reading rule: a mission with a main
 * path and an off-path step, a sub-mission, a character story, a chat thread
 * with a branch that rejoins, dialogue trees with a fork, a cinematic node
 * with an actor track, level-script evidence, voices, an archive, a lore
 * document, a caption, and words that lack a translation.
 */

import type { Database } from "bun:sqlite";

/** Localization keys the synthetic snapshot uses. */
export const K = {
  line1: "s_line1",
  opt1: "s_opt1",
  line2: "s_line2",
  line3: "s_line3",
  line4: "s_line4",
  line5: "s_line5",
  opt2: "s_opt2",
  slow: "s_slow",
  radio: "s_radio",
  title: "s_title",
  desc: "s_desc",
  obj: "s_obj",
  subDesc: "s_sub_desc",
  charDesc: "s_char_desc",
  sns1: "s_sns1",
  sns2: "s_sns2",
  sns3: "s_sns3",
  snsEnd: "s_sns_end",
  snsOpt1: "s_sns_opt1",
  snsOpt2: "s_sns_opt2",
  voiceTitle: "s_voice_title",
  voiceText: "s_voice_text",
  archiveTitle: "s_archive_title",
  archiveText: "s_archive_text",
  charName: "s_char_name",
  lore: "s_lore",
  caption: "s_caption",
  unlinked: "s_unlinked",
  untranslated: "s_untranslated",
  /** A very long body, kept in a language of its own for the regex budget test. */
  long: "s_long",
  nameId: "-7000000000000000001",
} as const;

const CN: Record<string, string> = {
  [K.line1]: "合成台词一：欢迎来到测试谷地",
  [K.opt1]: "合成选项甲",
  [K.line2]: "合成台词二",
  [K.line3]: "合成台词三",
  [K.line4]: "合成角色故事台词",
  [K.line5]: "合成演出台词",
  [K.opt2]: "合成演出选项",
  [K.slow]: "合成慢模式样本",
  [K.radio]: "合成无线电",
  [K.title]: "合成主线一",
  [K.desc]: "合成任务说明",
  [K.obj]: "合成目标",
  [K.subDesc]: "合成支线说明",
  [K.charDesc]: "应合成干员邀请前往测试谷地",
  [K.sns1]: "合成通讯消息",
  [K.sns2]: "合成通讯回复甲",
  [K.sns3]: "合成通讯回复乙",
  [K.snsEnd]: "合成通讯结尾",
  [K.snsOpt1]: "合成通讯选项一",
  [K.snsOpt2]: "合成通讯选项二",
  [K.voiceTitle]: "合成语音标题",
  [K.voiceText]: "合成语音台词",
  [K.archiveTitle]: "合成档案标题",
  [K.archiveText]: "合成档案正文",
  [K.charName]: "合成干员",
  [K.lore]: "合成文献正文",
  [K.caption]: "合成过场字幕",
  [K.unlinked]: "合成未关联键",
  [K.untranslated]: "合成英文缺译",
  [K.nameId]: "合成干员",
};

const EN: Record<string, string> = {
  [K.line1]: "Synthetic line one",
  [K.line3]: "Synthetic line three",
  [K.slow]: "Synthetic slow sample",
  [K.untranslated]: "",
};

/**
 * A body that keeps Bun's regex engine busy for seconds: a pattern such as
 * `a+b` rescans the run of letters from every position. Bun's engine cuts off
 * classic catastrophic backtracking by itself, so length is what makes a
 * scan slow here.
 */
export const CATASTROPHIC_BODY = "a".repeat(150000);

type Origin = [
  k: string,
  kind: string,
  src: string,
  scene: string,
  actor: string,
  seq: number,
];

const ORIGINS: Origin[] = [
  [
    K.line1,
    "dlg",
    "DialogTextTable/dlg_tmain1_1_1",
    "dlg_tmain1_1",
    "合成干员",
    0,
  ],
  [
    K.opt1,
    "option",
    "DialogOptionTable/option_dlg_tmain1_1_1_001",
    "dlg_tmain1_1",
    "",
    0,
  ],
  [
    K.line2,
    "dlg",
    "DialogTextTable/dlg_tmain1_1_2",
    "dlg_tmain1_1",
    "合成干员",
    0,
  ],
  [
    K.line3,
    "dlg",
    "DialogTextTable/dlg_tmain1_1_3",
    "dlg_tmain1_1",
    "测试员",
    0,
  ],
  [
    K.line4,
    "dlg",
    "DialogTextTable/dlg_tmain1_2_1",
    "dlg_tmain1_2",
    "测试员",
    0,
  ],
  [K.line5, "dlg", "DialogTextTable/dlg_cine_1_1", "dlg_cine_1", "合成干员", 0],
  [
    K.opt2,
    "option",
    "DialogOptionTable/option_dlg_cine_1_1_001",
    "dlg_cine_1",
    "",
    0,
  ],
  [K.slow, "dlg", "DialogTextTable/dlg_slow_1_1", "dlg_slow_1", "测试员", 0],
  [
    K.title,
    "mission",
    "MissionRuntimeAsset/tmain1/missionName/s_title",
    "tmain1",
    "",
    0,
  ],
  [
    K.desc,
    "mission",
    "MissionRuntimeAsset/tmain1/missionDescription/s_desc",
    "tmain1",
    "",
    0,
  ],
  [
    K.obj,
    "mission",
    "MissionRuntimeAsset/tmain1/questDic/tmain1_q#1/objectiveList/0/s_obj",
    "tmain1",
    "",
    0,
  ],
  [
    K.subDesc,
    "mission",
    "MissionRuntimeAsset/tsub/questDic/tsub_q#1/description/s_sub_desc",
    "tsub",
    "",
    0,
  ],
  [
    K.charDesc,
    "mission",
    "MissionRuntimeAsset/tchar1/questDic/tchar1_q#1/description/s_char_desc",
    "tchar1",
    "",
    0,
  ],
  [K.sns1, "sns", "SNSDialogTable/sns_tmain1_1/1", "sns_tmain1_1", "测试员", 1],
  [
    K.snsOpt1,
    "sns-option",
    "SNSDialogOptionTable/c1",
    "sns_tmain1_1",
    "管理员",
    1,
  ],
  [
    K.snsOpt2,
    "sns-option",
    "SNSDialogOptionTable/c2",
    "sns_tmain1_1",
    "管理员",
    1,
  ],
  [K.sns2, "sns", "SNSDialogTable/sns_tmain1_1/3", "sns_tmain1_1", "测试员", 1],
  [K.sns3, "sns", "SNSDialogTable/sns_tmain1_1/4", "sns_tmain1_1", "测试员", 1],
  [
    K.snsEnd,
    "sns",
    "SNSDialogTable/sns_tmain1_1/5",
    "sns_tmain1_1",
    "测试员",
    1,
  ],
  [K.radio, "radio", "RadioTable/r1/0", "radio_tsub_1", "测试员", 0],
  [
    K.voiceTitle,
    "voice",
    "CharacterTable/chr_0000_fixture/profileVoice/0/voiceTitle",
    "voice/chr_0000_fixture",
    "合成干员",
    0,
  ],
  [
    K.voiceText,
    "voice",
    "CharacterTable/chr_0000_fixture/profileVoice/0/voiceDesc",
    "voice/chr_0000_fixture",
    "合成干员",
    1,
  ],
  [
    K.archiveTitle,
    "archive",
    "CharacterTable/chr_0000_fixture/profileRecord/0/recordTitle",
    "archive/chr_0000_fixture",
    "合成干员",
    0,
  ],
  [
    K.archiveText,
    "archive",
    "CharacterTable/chr_0000_fixture/profileRecord/0/recordDesc",
    "archive/chr_0000_fixture",
    "合成干员",
    1,
  ],
  [
    K.charName,
    "table",
    "CharacterTable/chr_0000_fixture/name",
    "table/CharacterTable/chr_0000_fixture",
    "",
    0,
  ],
  [
    K.lore,
    "table",
    "PrtsAllItem/lore_1/contentList/0/content",
    "table/PrtsAllItem/lore_1",
    "",
    0,
  ],
  [
    K.caption,
    "text",
    "TextTable/cutscene_tmain1_9_1",
    "cutscene_tmain1_9",
    "",
    0,
  ],
];

type Link = [m: string, q: string, scene: string, role: string, path: string];

const LINKS: Link[] = [
  [
    "tmain1",
    "tmain1_q#1",
    "dlg_tmain1_1",
    "PlayDialog",
    "/questDic/tmain1_q#1/objectiveList/0/condition/dialogId",
  ],
  [
    "tmain1",
    "tmain1_q#1",
    "cutscene_tmain1_flag",
    "CheckLevelScriptPropertyBool",
    "/questDic/tmain1_q#1/objectiveList/1/condition",
  ],
  [
    "tmain1",
    "tmain1_q#2",
    "sns_tmain1_1",
    "PlaySNS",
    "/questDic/tmain1_q#2/objectiveList/0/condition/snsDialogId",
  ],
  [
    "tmain1",
    "tmain1_q#2",
    "tsub",
    "mission-state",
    "/questDic/tmain1_q#2/objectiveList/1/condition/_missionId/constValue",
  ],
  [
    "tmain1",
    "",
    "cutscene_missing",
    "PlayCutscene",
    "/actionMapRaw/dataMap/actionList/0/constValue",
  ],
  [
    "tsub",
    "tsub_q#1",
    "radio_tsub_1",
    "PlayRadio",
    "/questDic/tsub_q#1/objectiveList/0/condition/dialogId",
  ],
  [
    "tchar1",
    "tchar1_q#1",
    "dlg_tmain1_2",
    "PlayDialog",
    "/questDic/tchar1_q#1/objectiveList/0/condition/dialogId",
  ],
];

const objective = (label: string | null) => ({
  label,
  alternatives: [],
  type: "CheckTalkOptionFinish",
});

const MISSIONS: Record<string, Record<string, unknown>> = {
  tmain1: {
    id: "tmain1",
    title: "合成主线一",
    description: "合成任务说明",
    character: "",
    type: 0,
    path: ["tmain1_q#1", "tmain1_q#2", "tmain1_q#3"],
    steps: [
      {
        id: "tmain1_q#1",
        prev: [],
        desc: null,
        objectives: [objective("合成目标")],
      },
      {
        id: "tmain1_q#2",
        prev: ["tmain1_q#1"],
        desc: "合成台词二",
        objectives: [],
      },
      { id: "tmain1_q#3", prev: ["tmain1_q#2"], desc: null, objectives: [] },
      {
        id: "tmain1_q#9",
        prev: ["tmain1_q#3"],
        desc: "另列步骤",
        objectives: [],
      },
    ],
  },
  tsub: {
    id: "tsub",
    title: "合成支线",
    description: null,
    character: "",
    type: 9,
    path: ["tsub_q#1"],
    steps: [{ id: "tsub_q#1", prev: [], desc: "合成支线说明", objectives: [] }],
  },
  tchar1: {
    id: "tchar1",
    title: "合成角色故事",
    description: null,
    character: "chr_0000_fixture",
    type: 1,
    path: ["tchar1_q#1"],
    steps: [
      {
        id: "tchar1_q#1",
        prev: [],
        desc: "应合成干员邀请前往测试谷地",
        objectives: [],
      },
    ],
  },
};

const GRAPH_A = {
  type: 0,
  nodes: [
    {
      id: "n1",
      kind: "DialogTreeTextNode",
      lines: ["dlg_tmain1_1_1"],
      options: ["option_dlg_tmain1_1_1_001"],
    },
    {
      id: "n2",
      kind: "DialogTreeTextNode",
      lines: ["dlg_tmain1_1_2"],
      options: [],
    },
    {
      id: "n3",
      kind: "DialogTreeTextNode",
      lines: ["dlg_tmain1_1_3"],
      options: [],
    },
  ],
  edges: [
    ["n1", "n2"],
    ["n1", "n3"],
  ],
};

/** Two entries; only the cinematic one has timed lines, so it is preferred. */
const GRAPH_PREFERRED = {
  type: 0,
  nodes: [
    {
      id: "p2",
      kind: "DialogTreeCinematicNode",
      cinematic: "tl_cine",
      lines: [],
      options: [],
    },
    {
      id: "p3",
      kind: "DialogTreeTextNode",
      lines: ["dlg_tmain1_1_3"],
      options: [],
    },
    { id: "end", kind: "DialogTreeExLightNode", lines: [], options: [] },
  ],
  edges: [
    ["p2", "end"],
    ["p3", "end"],
  ],
};

const GRAPHS: Record<string, unknown> = {
  dlg_tmain1_1: GRAPH_A,
  dlg_tmain1_2: {
    type: 0,
    nodes: [
      {
        id: "n1",
        kind: "DialogTreeTextNode",
        lines: ["dlg_tmain1_2_1"],
        options: [],
      },
      { id: "e", kind: "DialogTreeExCameraNode", lines: [], options: [] },
    ],
    edges: [["n1", "e"]],
  },
  dlg_slow_1: {
    type: 0,
    nodes: [
      {
        id: "n1",
        kind: "DialogTreeTextNode",
        lines: ["dlg_slow_1_1"],
        options: [],
      },
    ],
    edges: [],
  },
  dlg_cine_1: {
    type: 0,
    nodes: [
      {
        id: "n1",
        kind: "DialogTreeCinematicNode",
        cinematic: "tl_cine",
        lines: [],
        options: [],
      },
      { id: "n2", kind: "DialogTreeExCameraNode", lines: [], options: [] },
    ],
    edges: [["n1", "n2"]],
  },
  dlg_pref_1: GRAPH_PREFERRED,
  // Belongs to the main mission by name; its line has no source record, so the text is missing.
  dlg_tmain1_3: {
    type: 0,
    nodes: [
      {
        id: "n1",
        kind: "DialogTreeTextNode",
        lines: ["dlg_tmain1_3_1"],
        options: [],
      },
      { id: "e", kind: "DialogTreeExCameraNode", lines: [], options: [] },
    ],
    edges: [["n1", "e"]],
  },
};

/** A thread as the game stores it: a message, a choice node without text of its own, replies that rejoin, an end node without text. */
const SNS = {
  start: "1",
  nodes: {
    "1": {
      actor: "测试员",
      body: "合成通讯消息",
      contentType: 1,
      end: false,
      next: "2",
      choices: [],
    },
    "2": {
      actor: null,
      body: null,
      contentType: 1,
      end: false,
      next: "",
      choices: [
        { id: "c1", label: "合成通讯选项一", to: "3" },
        { id: "c2", label: "合成通讯选项二", to: "4" },
      ],
    },
    "3": {
      actor: "测试员",
      body: "合成通讯回复甲",
      contentType: 1,
      end: false,
      next: "5",
      choices: [],
    },
    "4": {
      actor: "测试员",
      body: "合成通讯回复乙",
      contentType: 1,
      end: false,
      next: "5",
      choices: [],
    },
    "5": {
      actor: "测试员",
      body: "合成通讯结尾",
      contentType: 1,
      end: false,
      next: "6",
      choices: [],
    },
    "6": {
      actor: null,
      body: null,
      contentType: 1,
      end: true,
      next: "",
      choices: [],
    },
  },
};

const TRACK = {
  path: "fixture/t_cine_Actor.playable",
  clips: [{ start: 0, end: 2, key: "dlg_cine_1_1", options: [], offset: 0 }],
  timed: [
    { uid: "u1", start: 2, duration: 1, values: ["option_dlg_cine_1_1_001"] },
  ],
  unmatched: 0,
  optionCount: 1,
  unlinked: [],
};

const SCRIPT = "Data/Json/LevelScriptData/t_level.byte";

/** One script: event 7 enters action 1, which leads to action 2 then 3. */
const FLOW = {
  events: [{ id: 7, first: 1 }],
  nodes: [
    { id: 1, type: 1, start: 0, end: 10, next: 2, branches: [], scenes: [] },
    {
      id: 2,
      type: 1,
      start: 10,
      end: 20,
      next: 3,
      branches: [],
      scenes: ["dlg_tmain1_2"],
    },
    {
      id: 3,
      type: 1,
      start: 20,
      end: 30,
      next: -1,
      branches: [],
      scenes: ["dlg_tmain1_1"],
    },
  ],
};

const LEVELS = (snapshot: string) => ({
  snapshot,
  evidence: [
    {
      id: "dlg_tmain1_2",
      file: SCRIPT,
      pattern: "constant",
      mission: "tmain1",
      pos: 10,
      poolIndex: 0,
      action: 2,
      events: [7],
      anchors: [{ q: "tmain1_q#3", tracking: "npc" }],
    },
    {
      id: "dlg_tmain1_1",
      file: SCRIPT,
      pattern: "constant",
      pos: 20,
      poolIndex: 1,
      action: 3,
      events: [7],
      anchors: [],
    },
    {
      id: "cutscene_tmain1_flag",
      file: SCRIPT,
      pattern: "constant",
      pos: 30,
      poolIndex: 2,
      action: 3,
      events: [7],
      anchors: [],
    },
  ],
  flows: { [SCRIPT]: FLOW },
});

const CHARACTER_TABLE = {
  chr_0000_fixture: {
    name: { id: K.nameId, text: "" },
    engName: "Fixture",
    profession: 2,
    rarity: 5,
    profileRecord: [{ unlockType: 0, unlockValue: 0, recordID: "rec_0" }],
    profileVoice: [
      { unlockType: 0, unlockValue: 0, voId: "vo_0" },
      { unlockType: 4, unlockValue: 2, voId: "vo_1" },
    ],
  },
};

/** Replace the fixture's content with the synthetic snapshot. */
export function synthetic(db: Database, snapshot: string): void {
  for (const table of [
    "words",
    "origin",
    "missions",
    "links",
    "sns",
    "graph",
    "script",
    "tracks",
    "resources",
  ]) {
    db.run(`delete from ${table}`);
  }
  const word = db.prepare("insert into words values(?,?,?)");
  for (const [k, body] of Object.entries(CN)) word.run("CN", k, body);
  for (const [k, body] of Object.entries(EN)) word.run("EN", k, body);
  // Every other language has one row, as a passing snapshot must.
  for (const lang of [
    "TC",
    "JP",
    "KR",
    "RU",
    "MX",
    "BR",
    "DE",
    "FR",
    "VN",
    "TH",
    "ID",
    "IT",
  ]) {
    word.run(lang, K.line1, "");
  }
  word.run("TH", K.long, CATASTROPHIC_BODY);
  const origin = db.prepare("insert into origin values(?,?,?,?,?,?)");
  for (const row of ORIGINS) origin.run(...row);
  const link = db.prepare("insert into links values(?,?,?,?,?)");
  for (const row of LINKS) link.run(...row);
  const mission = db.prepare("insert into missions values(?,?)");
  for (const [id, data] of Object.entries(MISSIONS))
    mission.run(id, JSON.stringify(data));
  db.run("insert into sns values(?,?)", ["sns_tmain1_1", JSON.stringify(SNS)]);
  const graph = db.prepare("insert into graph values(?,?,?,?)");
  for (const [id, data] of Object.entries(GRAPHS))
    graph.run(
      id,
      `Dialog/Json/${id}.json`,
      "main/fixture.ab",
      JSON.stringify(data),
    );
  db.run("insert into script values(?,?,?,?)", ["dlg_tmain1_1", SCRIPT, 20, 1]);
  db.run("insert into tracks values(?,?)", ["tl_cine", JSON.stringify(TRACK)]);
  const resource = db.prepare("insert into resources values(?,?)");
  resource.run("levels", JSON.stringify(LEVELS(snapshot)));
  resource.run("tables/CharacterTable.json", JSON.stringify(CHARACTER_TABLE));
  for (const path of [
    "RichContentTable.json",
    "prts/PrtsAllItem.json",
    "wiki/WikiEntryDataTable.json",
  ]) {
    resource.run(path, "{}");
  }
}
