# S2-06B1｜HandState 接口说明 V1.0

从 `Src/domain/hand` 导入 `HandState`、命令、视图及错误类型。

| 接口 | 调用及结果 |
|---|---|
| `HandState.start({ handId, seatMap, positionSnapshot, randomSource })` | 盲注已由协调器提交后调用一次。使用冻结的位置快照与 SeatMap 核对参局身份，洗牌一次并完成两轮底牌。返回 `preflop`、revision 0 的状态实例。 |
| `handId`、`revision`、`street`、`positionSnapshot`、`participantIds`、`remainingCardCount` | 只读元数据。`participantIds` 从 BTN 起按物理顺时针排列。 |
| `dealFlop(command)`、`dealTurn(command)`、`dealRiver(command)` | 命令包含 `handId` 和 `expectedRevision`。只处理指定的一街，返回成功后的 `PublicHandView`。 |
| `publicView()` | 当前冻结投影，包含手牌 ID、版本、牌街、位置、参局身份、公共牌以及获准公开的底牌与玩家 ID。 |
| `playerViewFor(viewerId)` | 由协调器使用已绑定身份生成冻结投影，包含公共信息以及该玩家的 `viewerId` 和 `ownHoleCards`。 |
| `revealHoleCards(command)` | 命令额外包含 `playerIds`、`eligiblePlayerIds`、当前已提交的 `bettingState`，返回该手累计公开的冻结底牌数组。 |

协调器持有唯一的当前实例，负责生成唯一的手牌 ID、分配个人投影并提供已核定的公开授权。消费方接收投影。牌堆、烧牌和其他玩家的未公开底牌仅存于运行时私有快照。历史投影保留生成时的版本。协调器应基于最新手牌 revision 提交每项操作，下注 revision 由 S2-04 单独维护。

亮牌使用同一 handId、同一位置快照引用和当前街的已完成下注状态，终止原因为 `no-further-betting-possible` 或河牌的 `actions-complete`。协调器从 S2-06A 的逐池资格取公开名单，核定具体请求。自动补牌时应先在起始街公开，再调用余下各街的发牌命令。仅剩一名未弃牌者、Folded、未获授权和重复请求均会拒绝。一个批次包含不合格请求时，整批保持原状态。

非法领域命令抛出 `HandError`。重点错误码包括 `HAND_MISMATCH`、`STALE_STATE`、`POSITION_MISMATCH`、`INVALID_STREET`、`INVALID_BOARD`、`INSUFFICIENT_CARDS`、`DUPLICATE_CARD`、`INVALID_CARD_STATE`、`UNKNOWN_PLAYER`、`INVALID_REVEAL`、`ALREADY_REVEALED`。注入的随机源遵循 S2-02 的原始校验合同。拒绝时当前快照、版本、牌堆和已有投影均保持提交前状态。

