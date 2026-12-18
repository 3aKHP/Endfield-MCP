/**
 * Opt-in reading notes for two audited story scopes.
 *
 * Each note attaches a scene to a mission step by hand, with a short reason.
 * Notes never become mission edges and never change how a scene is
 * classified; they only suggest where in the reading a scene fits. They are
 * kept apart from extracted evidence so that a reader can always tell them
 * apart.
 */

export interface GuideNote {
  /** Step the scene is suggested for. */
  quest: string;
  reason: string;
  /** Reading order of the notes, as curated. */
  rank: number;
}

type Entry = [
  mission: string,
  step: number,
  reason: string,
  items: string,
  stem?: string,
];

// [mission, step number, reason, "kind:number …", scene stem for other missions]
const DREAM: Entry[] = [
  ["sm2l9m1", 3, "会合后前往大石碑，尚未开始查看碑文。", "black:1 2"],
  ["sm2l9m1", 4, "跟随途中提及积雪下的石碑。", "radio:15 radio:17"],
  ["sm2l9m1", 5, "进入梦境前可再次检查碑文。", "radio:14"],
  ["sm2l9m1", 12, "仪式启动的转场。", "black:3"],
  ["sm2l9m2", 1, "初入梦境，火光和残缺的石碑可供调查。", "radio:6 32 text:20"],
  ["sm2l9m2", 9, "探索迷雾时的提示。", "radio:12"],
  [
    "sm2l9m2",
    17,
    "追逐消失的密文，按同一谜题归组。",
    "radio:26 radio:27 radio:28 radio:29",
  ],
  ["sm2l9m2", 8, "寻找下一片密文时的探索提示。", "radio:9"],
  ["sm2l9m2", 5, "三个目标共用区域，归入其中明确要求搜集密文的一步。", "12"],
  ["sm2l9m2", 6, "先发现冬季密文缺失，再找到代表冬季的火炬。", "13 14"],
  [
    "sm2l9m2",
    10,
    "四句完整碑文分别对应四季，交互顺序未定。",
    "radio:21 radio:22 radio:23 radio:24",
  ],
  ["sm2l9m2", 7, "对白说明已经放置符文，即将进入梦中梦。", "15"],
  ["sm2l9m3", 2, "目标提示查看留言。", "text:1 radio:1"],
  ["sm2l9m3", 3, "春季入口旁的可选提示。", "24"],
  ["sm2l9m3", 4, "与春季调查物出现在同一关卡脚本。", "text:5 text:6 text:7"],
  ["sm2l9m3", 5, "夏季入口及可选提示。", "25 26"],
  ["sm2l9m3", 6, "长箭、毛毯和信件与夏季关卡相关。", "36 37 text:10"],
  ["sm2l9m3", 7, "秋季入口及可选提示。", "27 28"],
  ["sm2l9m3", 8, "秋季调查物与信件。", "text:14 text:16"],
  ["sm2l9m3", 9, "冬季风雪和最后一份手稿的提示。", "radio:34 30"],
  ["sm2l9m3", 10, "冬季的备忘录及婴儿相关信件。", "text:19 text:21"],
  ["sm2l9m3", 11, "手杖描述回顾四季，归入离开前的探索。", "21"],
  ["sm2l9m1", 14, "回到雪松林后谈论刚才的梦。", "22"],
];

const MAIN_11: Entry[] = [
  ["e7m1", 1, "内寨通路受阻，先调查观测站。", "9 10"],
  ["e7m1d5", 2, "抵达观测站。", "black:1", "e7m1"],
  ["e7m1d5", 7, "观测站战斗结束后谈及撤退者。", "6", "e7m1"],
  ["e7m1", 10, "返回储备站。", "black:2"],
  ["e7m1", 13, "询问战斗后的伤势，可能是可选交谈。", "12"],
  ["e7m2", 2, "暗门开启及密道中的调查物。", "black:1 8 12"],
  ["e7m2", 7, "刚进入寨子时对异常安静的反应。", "2d5 14"],
  ["e7m2", 10, "牢笼、被困寨民及解救后的交谈。", "10 11 13 black:2 6d5"],
  ["e7m3", 34, "水桶中的人和转桥机关提示。", "8 11 12"],
  ["e7m3", 9, "战后确认队伍安全。", "2"],
  ["e7m3", 10, "寻找汤汤时询问寨民。", "13 15"],
  ["e7m3", 12, "获救后安置同伴。", "black:1"],
  ["e7m3", 15, "追击阶段关联的过场，具体触发时点未知。", "cutscene:1"],
  ["e7m3", 16, "追击后检查伤势，随后分别与两人交谈。", "4"],
  ["e7m3", 29, "寨民见到汤汤后指路。", "16 17"],
  ["e7m3", 22, "前往祖泉途中出现失控痕迹。", "7"],
  ["e7m4", 1, "与汤汤交谈并决定是否出发。", "4 8"],
  ["e7m4", 3, "遭遇阮一、战斗及相关过场。", "1 cutscene:2"],
  ["e7m4", 4, "战后汤汤的反应。", "2"],
  ["e7m4", 6, "独处后的祖泉调查物。", "black:1 7"],
  ["c27m1", 1, "时间跳转和任务开场通讯。", "black:1 sns:1"],
  ["c27m1", 10, "发出消息后再次询问河佬。", "10"],
  ["c27m1", 5, "围绕汤汤去向的多组打探对象。", "11 12 13 14"],
  ["c27m1", 6, "在水车附近找到汤汤。", "7"],
  ["c27m1", 9, "遭遇残党后的交谈。", "9"],
  ["c27m2", 3, "向青芜领取礼物。", "1"],
  ["c27m2d5", 14, "指向地下水渠的情报。", "17", "c27m2"],
  ["c27m2d5", 16, "在地下水渠追查可疑人员。", "10 11", "c27m2"],
  [
    "c27m2d5",
    19,
    "拆弹阶段的相关场景，可能包含不同结果。",
    "12 15 14",
    "c27m2",
  ],
  ["c27m3", 3, "到达约定地点后等待。", "black:1 1"],
  ["c27m3", 5, "扫描时发现打斗痕迹。", "4"],
  ["c27m3", 6, "受围攻时的对白。", "5"],
  ["c27m3", 7, "处理伤势。", "black:2 6"],
  ["c27m3", 8, "商讨追踪残党的办法。", "10"],
  ["c27m4", 1, "河边的大雾与藏身处入口。", "13"],
  ["c27m4d5", 2, "进入藏身处时的关门事件。", "17", "c27m4"],
  ["c27m4d5", 7, "遇到离开寨子的残党。", "3", "c27m4"],
  [
    "c27m4d5",
    8,
    "搜查房间及箱中遗物，调查物并列。",
    "5 15 16 19 22 black:1 6",
    "c27m4",
  ],
  ["c27m4d5", 12, "战斗结束后的第二次谈判。", "9 black:2 10", "c27m4"],
  ["c27m4", 5, "去祖泉途中谈及兄长。", "21"],
  ["c27m4", 3, "埋葬时的独白与过场。", "11 cutscene:1"],
  ["c27m5", 5, "购买气球及收到气球后的回应。", "1 black:1 2"],
  ["c27m5", 7, "用餐与火锅店相关片段。", "4 8"],
  ["c27m5", 12, "在总桩办公室与庄方宜谈话。", "9 black:2"],
];

const NOTES: ReadonlyMap<string, GuideNote> = build();

function build(): ReadonlyMap<string, GuideNote> {
  const notes = new Map<string, GuideNote>();
  const add = ([owner, step, reason, items, stem = owner]: Entry): void => {
    for (const token of items.split(" ")) {
      const [kind, n] = token.includes(":") ? token.split(":") : ["dlg", token];
      const key = `${kind}_${stem}_${n}`;
      const quest = `${owner}_q#${step}`;
      if (notes.has(key)) throw Error(`duplicate guide entry ${key}`);
      notes.set(key, { quest, reason, rank: notes.size });
    }
  };
  // The dream scope shares one scene stem across its three missions.
  for (const [owner, step, reason, items] of DREAM)
    add([owner, step, reason, items, "sm2l9m1"]);
  for (const entry of MAIN_11) add(entry);
  return notes;
}

/** The curated note for a scene, when there is one. */
export function guideNote(scene: string): GuideNote | undefined {
  return NOTES.get(scene);
}
