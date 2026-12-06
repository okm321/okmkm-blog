---
title: "Goでgraceful shutdownを実装したので仕組みを整理してみた"
tags: ["go", "graceful shutdown"]
publishedAt: "2026-12-06"
---

## はじめに

最近、個人開発しているGoのAPI（admin-api）にgraceful shutdownを入れる機会があったので、自分の理解の整理も兼ねて、仕組みと実装をまとめてみたいと思います！

graceful shutdownは、ざっくり言うと止める合図（SIGTERMやSIGINT）を受けたら新しい接続は断りつつ、処理中のリクエストはちゃんと返し終えてから止まる、という仕組みです。

## 全体の流れ

まずは全体像からです。シグナルを受けてから止まるまでをシーケンス図にすると、こんな感じになります。

```mermaid
sequenceDiagram
  participant OS as OS / ECS
  participant Main as main側<br/>(run / serve)
  participant Srv as サーバー<br/>(ListenAndServe)
  participant A as リクエストA
  participant B as リクエストB

  autonumber
  Main->>+Srv: goroutineで起動
  A->>Srv: GET /slow(3秒かかる)
  activate A
  OS->>Main: SIGTERM(Ctrl+CならSIGINT)
  Note over Main: NotifyContextのctxが閉じる<br/>→ selectがctx.Done()側で抜ける
  Main->>+Main: srv.Shutdown(shutdownCtx)
  Main->>Srv: Listenerを閉じる
  Srv--)-Main: すぐErrServerClosedを返す<br/>(errChに送って終了)
  B-xSrv: 接続できない(curl exit 7)
  rect rgba(37, 99, 235, 0.15)
    Note over Main,Srv: Shutdownの待ち区間(上限: ShutdownTimeout)
    Main->>Srv: idleな接続を閉じ、処理中のAが終わるのを待つ
    Srv-->>A: 200 OK
    deactivate A
  end
  Note over Main: Shutdownが戻る
  deactivate Main
  Main->>Main: <-errChでErrServerClosedを受け取る → return nil
```

1. `main`がgoroutineで`ListenAndServe`を起動する
2. リクエストAが3秒かかる`/slow`を呼ぶ。ここから処理中
3. Aの処理中にSIGTERM（Ctrl+CならSIGINT）が届き、`NotifyContext`の`ctx`が閉じて`select`が`ctx.Done()`側で抜ける
4. `main`が`srv.Shutdown(shutdownCtx)`を呼ぶ
5. `Shutdown`がまずlistenerを閉じる
6. `ListenAndServe`はすぐ`ErrServerClosed`を返し、goroutineは`errCh`に送って終了
7. 後から来たリクエストBは接続できない
8. `Shutdown`はidleな接続を閉じ、処理中のAが終わるのを待つ（上限は`ShutdownTimeout`）
9. Aに200が返り、`Shutdown`が戻る
10. `main`が`<-errCh`で`ErrServerClosed`を受け取り、`return nil`

ここでのポイントは2つです！

- **`ListenAndServe`は`Shutdown`が呼ばれた直後に`ErrServerClosed`を返す**。処理中のリクエストが終わるのを待つのは`Shutdown`のほう
- なので`main`側は`ListenAndServe`の戻りではなく`Shutdown`の戻りを待ってから終わる

では、ここからは実装のポイントを1つずつ見ていきましょう！

## 仕組みと実装のポイント

### mainとrunとserveに分ける

まずは関数の分け方からです。今回のコードは`main`・`run`・`serve`の3つの関数に役割を分けています。

- `main`: `run`を呼んで、エラーが返ってきたら`os.Exit(1)`で終了するだけ
- `run`: シグナルを受け取る準備（後述の`NotifyContext`）や設定を用意して、`serve`を呼ぶ
- `serve`: サーバーの起動からShutdownまで。この記事のメインはここ

```go
func main() {
 if err := run(); err != nil {
  slog.Error("server exited", "err", err)
  os.Exit(1)
 }
}

func run() error {
 ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
 defer stop()

 cfg := Config{Port: "8080", ShutdownTimeout: 10 * time.Second}
 return serve(ctx, cfg, newHandler())
}
```

なんでわざわざ`main`と`run`を分けているかというと、**`os.Exit`を呼ぶと`defer`が実行されない**からです！

`defer`は関数を`return`で抜けるときに実行されますが、`os.Exit`は関数を抜けずにその場でプロセスを終わらせます。`main`に全部書くとこうなります。

```go
// NG: mainに全部書く
func main() {
 ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
 defer stop()

 cfg := Config{Port: "8080", ShutdownTimeout: 10 * time.Second}
 if err := serve(ctx, cfg, newHandler()); err != nil {
  slog.Error("server exited", "err", err)
  os.Exit(1) // ここで即終了するので、defer stop()は実行されない、、
 }
}
```

そこで`defer`は`run`に書き、`run`はエラーを`return`するだけにしています。`run`の`defer`が走ってから`main`が`os.Exit(1)`するので、**後片付けが全部終わってから終了できる**という感じです！

正直、今回の`stop()`だけなら実害はほぼありません。ただ、DBの接続を閉じるなど後片付けの処理はあとから増えがちなので、最初からこの形にしています。

### signal.NotifyContextでシグナルをctxに変換する

`run`の最初の2行がここです。

```go
ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
defer stop()
```

ここでは、SIGINTとSIGTERMを`ctx`の終了に変換しています。

- SIGINT: ターミナルでCtrl+Cを押したときに届く。ローカルで動かしているときの止め方
- SIGTERM: `kill`コマンドや、ECSがタスクを止めるときに届く。本番で止まるときはこっち

どちらが届いても同じ流れでShutdownに進みます。

大事なのは、**`stop`を呼ぶまではシグナルのデフォルト動作（プロセスの終了）が起きない**ことです（[公式ドキュメント](https://pkg.go.dev/os/signal#NotifyContext)）。なのでSIGTERMを受けてもすぐには終わらず、そのあいだにShutdownを進められます。

`stop`は`defer`で`run`を抜けるときに呼んでいます。ちなみにこの書き方だと、Shutdownで待っているあいだに2回目のCtrl+Cを押してもプロセスは止まりません。

### ListenAndServeはgoroutineで起動し、errChはバッファ1

```go
errCh := make(chan error, 1)
go func() {
 slog.Info("admin-api listening", "port", cfg.Port)
 errCh <- srv.ListenAndServe()
}()
```

`ListenAndServe`はサーバーが止まるまで戻ってこないので、別のgoroutineで起動して戻り値を`errCh`に送ります。

`make(chan error, 1)`の`1`がバッファで、受け取る側がいなくても値を1つまでチャネルに置いておけます。バッファがないと、送る側は受け取られるまで`errCh <- ...`で待ち続けます。

バッファ1にしているのは、`Shutdown`が上限を過ぎてエラーを返したときなど、`serve`が`errCh`を受け取らずに`return`するケースがあるからです。バッファがないと、サーバーのgoroutineが送信で止まったまま残ってしまいます。バッファ1なら値を置いて終われます。

### selectで「サーバーの停止」と「止める合図」を待つ

```go
select {
case err := <-errCh:
 return err
case <-ctx.Done():
}
```

`select`なので、先に起きたほうで抜けます。

- `errCh`側: `ListenAndServe`が戻った、つまりサーバーが自分で止まったとき。起動に失敗した場合などで、そのままエラーを返す
- `ctx.Done()`側: SIGINTかSIGTERMが届いたとき。`select`を抜けてShutdownに進む

たとえば同じportでもう1つ起動すると、`errCh`側で抜けて`Shutdown`は呼ばれずに終わります。

```
INFO admin-api listening
ERROR exited error="listen tcp :18080: bind: address already in use"
exit=1
```

### Shutdownが内部でやること

```go
if err := srv.Shutdown(shutdownCtx); err != nil {
 return err
}
```

`Shutdown`の中で何が起きているかは、[公式ドキュメント](https://pkg.go.dev/net/http#Server.Shutdown)に次の順で書かれています。

1. 開いているlistenerをすべて閉じる。以降、新しい接続は受け付けない
2. idleな（リクエストを処理していない）接続を閉じる
3. 処理中の接続がidleに戻って閉じられるまで待つ

気をつけたいのが、**3の待ち時間には上限がない**ことです。終わらないリクエストが1つあると、サーバーはいつまでも止まりません。なので上限付きのcontextを渡して（次の項目）、期限が来たら`Shutdown`が`context deadline exceeded`を返して諦めるようにしています。上限が短すぎると処理中のリクエストは切れるので、そこは注意です。

### 上限のcontextはcontext.Background()から作る

```go
shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
defer cancel()
```

手元にある`ctx`からそのまま作りたくなるところですが、`ctx`から作るのはNGです。

```go
// NG: ctxはselectを抜けた時点で終わっている
shutdownCtx, cancel := context.WithTimeout(ctx, cfg.ShutdownTimeout)
```

子のcontextは親が終わると一緒に終わります。`select`を抜けた時点で`ctx`はシグナルで終わっているので、そこから作ると上限を10秒にしても`Shutdown`は待たずに戻ってしまいます。

実際に上限2秒で比べてみた出力がこちらです。

```
ctx から作った: 0s context canceled
Background から作った: 2.001s context deadline exceeded
```

`ctx`から作ったほうは待たずに0秒で戻っていますね。ということで、**上限のcontextはシグナルとは関係のない`context.Background()`から作る**ようにしています。

### <-errChでErrServerClosedを確認する

```go
if err := <-errCh; !errors.Is(err, http.ErrServerClosed) {
 return err
}
return nil
```

`http.ErrServerClosed`（文字列は`http: Server closed`）は`Shutdown`が呼ばれた直後に`errCh`に届きますが、`serve`が受け取るのは`Shutdown`が戻った後です。

`ErrServerClosed`は「Shutdownで止めた」ことを表す値なので、`errors.Is`で除外してエラー扱いしません。`err != nil`だけで判定すると、正常に止めたのに終了コード1で終わってしまいます。

## 完成形のコード

ここまでの内容をまとめると、こんな感じになります！`/slow`は動作確認用の、3秒かかるエンドポイントです。

```go
package main

import (
 "context"
 "errors"
 "log/slog"
 "net/http"
 "os"
 "os/signal"
 "syscall"
 "time"
)

type Config struct {
 Port            string
 ShutdownTimeout time.Duration
}

func main() {
 if err := run(); err != nil {
  slog.Error("server exited", "err", err)
  os.Exit(1)
 }
}

func run() error {
 ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
 defer stop()

 cfg := Config{Port: "8080", ShutdownTimeout: 10 * time.Second}
 return serve(ctx, cfg, newHandler())
}

func newHandler() http.Handler {
 mux := http.NewServeMux()
 mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
  w.WriteHeader(http.StatusOK)
 })
 mux.HandleFunc("GET /slow", func(w http.ResponseWriter, _ *http.Request) {
  time.Sleep(3 * time.Second)
  w.Write([]byte("slow done\n"))
 })
 return mux
}

func serve(ctx context.Context, cfg Config, handler http.Handler) error {
 srv := &http.Server{
  Addr:              ":" + cfg.Port,
  Handler:           handler,
  ReadHeaderTimeout: 5 * time.Second,
 }

 errCh := make(chan error, 1)
 go func() {
  slog.Info("admin-api listening", "port", cfg.Port)
  errCh <- srv.ListenAndServe()
 }()

 select {
 case err := <-errCh:
  return err
 case <-ctx.Done():
 }

 slog.Info("shutting down")
 shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
 defer cancel()
 if err := srv.Shutdown(shutdownCtx); err != nil {
  return err
 }
 if err := <-errCh; !errors.Is(err, http.ErrServerClosed) {
  return err
 }

 return nil
}
```

## 動作確認

では、完成形のコードで、処理中のリクエストをちゃんと返し終えてから止まるかを確認してみます！

- Go 1.27.3で実行
- 3秒かかる`/slow`を、起動から0.5秒の時点で呼ぶ（リクエストA）
- 1.0秒の時点でサーバーにSIGTERMを送る
- SIGTERMの後に、もう1つリクエストを送る（リクエストB）

まずはサーバー側のログです。`stopped`の行は確認用に足したログで、`ListenAndServe`の戻り値と`Shutdown`が待った時間を出しています。

```
INFO admin-api listening
INFO shutting down
INFO stopped listenAndServe="http: Server closed" isServerClosed=true waited=2.7s
```

続いて、クライアント側の出力です。

```
curl B: http=000   接続できない(curl exit 7)
slow done
curl A: http=200
```

- A: SIGTERMの後も処理が続き、200で返った
- B: `Shutdown`が最初にlistenerを閉じたので、接続できない（curl exit 7）
- サーバー: `ListenAndServe`は`ErrServerClosed`を返し、`Shutdown`はAを2.7秒待ってから戻って止まった

全体の流れで書いた順番どおりに動いていることが確認できました！

## まとめ

以上がGoのgraceful shutdownの仕組みと実装のまとめでした！

- `signal.NotifyContext`でシグナルを`ctx`に変換して、`select`で止める合図を待つ
- 処理中のリクエストを待つのは`ListenAndServe`ではなく`Shutdown`のほうなので、`Shutdown`の戻りを待ってから終わる
- 上限のcontextは`context.Background()`から作る

個人的には、`ListenAndServe`が戻った時点ではまだ処理中のリクエストが残っている、という順番をシーケンス図にして整理できたのがよかったです！
