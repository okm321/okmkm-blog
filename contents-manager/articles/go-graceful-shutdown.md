---
title: "Goでgraceful shutdownを実装する入門ガイド"
tags: ["go", "graceful shutdown", "ecs"]
publishedAt: "2026-12-06"
---

## はじめに

Goの`net/http`で書いたサーバーに、graceful shutdownを実装しました。この記事では、graceful shutdownが何をする仕組みなのかを説明し、実装を1ステップずつ組み立て、実際にSIGTERMを送って挙動を確かめた結果を載せます。最後に、ECSで動かすときに合わせておく設定を書きます。

前提はこんな感じです。

- **Go**: 1.27.3（実験もこのバージョンで実行）
- **HTTPサーバー**: 標準ライブラリの`net/http`
- **実行環境**: ECS（最後の節のみ）

## graceful shutdownとは

graceful shutdownは、止める合図（SIGTERM）を受けたら新しい接続を断り、処理中のリクエストを返し終えてから止まる仕組みです。

この仕組みが必要になるのは、デプロイのたびにサーバーが止められるからです。ECSなどのコンテナ環境では、新しいバージョンに入れ替えるときに古いコンテナへSIGTERMが送られます。SIGTERMを受けたプロセスが何もせずにそのまま終了すると、その瞬間に処理していたリクエストは応答を返せないまま切れます。クライアントから見ると、デプロイのタイミングでたまたま送ったリクエストだけが失敗することになります。

## 何もしないとどうなるか

graceful shutdownを入れていないサーバーを、実際に止めてみました。`ListenAndServe`を呼ぶだけの素朴なサーバーです。

```go
func main() {
	http.ListenAndServe(":8080", newHandler())
}
```

`newHandler`には、3秒かかる`/slow`というエンドポイントを置いています（中身は後の完成形のコードに載せます）。この`/slow`をcurlで呼び、処理中にSIGTERMを送ると、curlは次のように終わりました。

```
curl A: http=000   空の応答(curl exit 52)
```

curlのexit code 52は、サーバーから何も返ってこなかったことを表します。SIGTERMでプロセスが終了し、処理中だったリクエストが応答を返す前に切れたためです。

## 実装をステップで組み立てる

ここから、graceful shutdownを1ステップずつ実装します。最終的な形は後の「完成形のコード」にまとめています。

### 1. mainをrun() errorにしてシグナルをctxで受け取る

まず、`main`の中身を`run() error`に移し、`os.Exit`は`main`だけで呼ぶ形にします。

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

`os.Exit`を`main`に寄せるのは、`defer`を確実に走らせるためです。`os.Exit`はその場でプロセスを終わらせるので、`run`の中で呼ぶと、`run`に書いた`defer stop()`などが実行されません。`run`はエラーを返すだけにしておけば、`run`の`defer`がすべて走ったあとで`main`が終了コードを決められます。

`signal.NotifyContext`は、SIGINT（Ctrl+C）とSIGTERMを`ctx`の終了に変換します。[公式ドキュメント](https://pkg.go.dev/os/signal#NotifyContext)によると、返された`ctx`の`Done`は、指定したシグナルが届く、`stop`が呼ばれる、親のcontextが終わる、のいずれかで閉じます。

また、`stop`を呼ぶまでは、シグナルのデフォルト動作（プロセスの終了）は起きません。SIGTERMを受けてもプロセスがすぐに終わらないので、そのあいだにShutdownの処理を進められます。ドキュメントは、処理が終わったら速やかに`stop`を呼ぶよう勧めているので、ここでは`defer stop()`で`run`を抜けるときに呼んでいます。この書き方では、Shutdownで待っているあいだにもう一度Ctrl+Cを押してもプロセスは終わりません。

### 2. ListenAndServeをgoroutineで起動する

次に、サーバーを起動する関数`serve`を書きます。`ListenAndServe`はサーバーが止まるまで戻らないので、別のgoroutineで起動し、戻り値を`errCh`に送ります。

```go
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
```

`errCh`はバッファ1にしています。後で説明するとおり、`serve`は`errCh`を受け取らずに先に`return`する場合があります。バッファがないと、そのときサーバーのgoroutineは受け手のいない`errCh <- ...`で止まったままになります。バッファ1なら、受け手がいなくても値を1つ置いてgoroutineを終えられます。

### 3. selectで「サーバーの停止」と「止める合図」を待つ

起動したら、`select`で2つのうち先に起きたほうを待ちます。

```go
select {
case err := <-errCh:
	return err
case <-ctx.Done():
}
```

`errCh`に値が届くのは、`ListenAndServe`が戻ったとき、つまりサーバーが自分で止まったときです。起動に失敗した場合などがこれにあたり、そのままエラーを返します。

`ctx.Done()`が閉じるのは、SIGINTかSIGTERMが届いたときです。この場合は`select`を抜けて、次のShutdownに進みます。

### 4. 上限付きのcontextでShutdownを呼ぶ

止める合図を受けたら、`srv.Shutdown`を呼びます。

```go
slog.Info("shutting down")
shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
defer cancel()
if err := srv.Shutdown(shutdownCtx); err != nil {
	return err
}
```

`Shutdown`は、処理中のリクエストが終わるまで待ってから戻ります。ただし、待ち時間に上限がないと、終わらないリクエストが1つあるだけでサーバーはいつまでも止まりません。そこで`context.WithTimeout`で上限（ここでは`cfg.ShutdownTimeout`の10秒）を付けたcontextを渡します。上限を過ぎると、`Shutdown`は待つのをやめてcontextのエラーを返します。

上限のcontextを`ctx`ではなく`context.Background()`から作っている理由は、後の「ハマりどころ」で説明します。

### 5. errChでErrServerClosedを確認する

最後に、`errCh`から`ListenAndServe`の戻り値を受け取ります。

```go
if err := <-errCh; !errors.Is(err, http.ErrServerClosed) {
	return err
}
return nil
```

`Shutdown`が呼ばれると、`ListenAndServe`はすぐに`http.ErrServerClosed`を返します。サーバーのgoroutineはそれを`errCh`に送って終わります。値が`errCh`に届くのは`Shutdown`が呼ばれた直後ですが、`serve`は`Shutdown`が戻るまでブロックしているので、受け取るのは`Shutdown`が戻った後です。

`ErrServerClosed`は「Shutdownで止めた」ことを表す値なので、エラー扱いせずに`nil`を返します。それ以外の値が届いた場合だけエラーとして返します。

なお、上限を過ぎて`Shutdown`がエラーを返した場合は、手順4の`return err`で`errCh`を受け取らずに抜けます。手順2で`errCh`をバッファ1にしたのは、この場合にサーバーのgoroutineが送信で止まらないようにするためです。

### 完成形のコード

ここまでをまとめると、次のようになります。`/slow`は後の実験で使う、3秒かかるエンドポイントです。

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

## Shutdownは何をしているか

`srv.Shutdown`の動きは、[公式ドキュメント](https://pkg.go.dev/net/http#Server.Shutdown)に次の順で書かれています。

1. 開いているlistenerをすべて閉じる。これ以降、新しい接続は受け付けない
2. idleな（リクエストを処理していない）接続を閉じる
3. 処理中の接続がidleに戻って閉じられるまで待つ。待ち時間に上限はない

3の「上限はない」が、手順4で上限付きのcontextを渡した理由です。渡したcontextが先に期限切れになると、`Shutdown`は待つのをやめてcontextのエラー（`context deadline exceeded`）を返します。

また、`Shutdown`が呼ばれると、`ListenAndServe`はすぐに`ErrServerClosed`を返します。ドキュメントには、プログラムはそこで終了せず、`Shutdown`が戻るのを待つ必要があると書かれています。`ListenAndServe`が戻った時点で終了すると、まだ処理中のリクエストが切れてしまうためです。今回の実装では、`main`側の`serve`が`Shutdown`の戻りを待っているので、この条件を満たしています。

なお、一度`Shutdown`したServerは再利用できません。止めたあとにもう一度起動したい場合は、新しい`http.Server`を作ります。

## 実験で確かめる

完成形のコードが本当に処理中のリクエストを返し終えてから止まるのかを、実際にSIGTERMを送って確かめました。

### 実験の条件

- Go 1.27.3で実行
- 3秒かかる`/slow`を、起動から0.5秒の時点で呼ぶ（リクエストA）
- 1.0秒の時点でサーバーにSIGTERMを送る
- SIGTERMの後に、もう1つリクエストを送る（リクエストB）

これを3つの条件で比べました。

- gracefulあり（上限10秒）: 完成形のコード
- gracefulなし: `ListenAndServe`だけを呼ぶ版
- gracefulあり（上限1秒）: 完成形のコードで`ShutdownTimeout`を1秒にした版

実験用のコードには、`Shutdown`が待った時間などを出すログを足しています。

### 結果

| 条件 | リクエストA（処理中） | リクエストB（SIGTERM後） |
| --- | --- | --- |
| gracefulあり（上限10秒） | 200 OK。`Shutdown`は2.7秒待って戻った | 接続できない（curl exit 7） |
| gracefulなし | 空の応答で切れる（curl exit 52） | - |
| gracefulあり（上限1秒） | `context deadline exceeded`で`Shutdown`が戻り、空の応答で切れる（curl exit 52） | - |

gracefulありの上限10秒では、SIGTERMの後もAを返し終えるまでサーバーが止まりませんでした。一方で、SIGTERMの後に来たBは接続できていません。`Shutdown`が最初にlistenerを閉じたためです。

上限1秒では、Aが終わる前に上限が来たので、`Shutdown`は`context deadline exceeded`を返しました。`serve`はそのエラーを返して終わり、プロセスが終了した時点でAは切れています。上限は、処理中のリクエストを待つ時間の最大値なので、リクエストの残りの処理時間より短いと、graceful shutdownを入れていても切れます。

### ログ

上限10秒の場合のサーバー側のログです。`stopped`の行は実験用に足したログで、`ListenAndServe`の戻り値と`Shutdown`が待った時間を出しています。

```
INFO admin-api listening
INFO shutting down
INFO stopped listenAndServe="http: Server closed" isServerClosed=true waited=2.7s
```

同じ実験のクライアント側の出力です。Bが先に失敗し、その後にAが返っています。

```
curl B: http=000   接続できない(curl exit 7)
slow done
curl A: http=200
```

上限1秒の場合の出力です。

```
INFO shutting down
ERROR shutdown failed error="context deadline exceeded" waited=1s
curl A: http=000   空の応答(curl exit 52)
```

## ハマりどころ

### 上限のcontextを終わったctxから作ると0秒で切れる

手順4で、上限のcontextを`ctx`から作ると、上限を10秒にしても`Shutdown`は待たずに戻ります。

```go
// NG: ctxはselectを抜けた時点で終わっている
shutdownCtx, cancel := context.WithTimeout(ctx, cfg.ShutdownTimeout)
```

contextには親子関係があり、子のcontextは「自分の上限が来た」か「親が終わった」の早いほうで終わります。`select`を抜けた時点で`ctx`はシグナルによってすでに終わっているので、そこから作った子も最初から終わった状態になります。

終わった`ctx`から作った場合と、`context.Background()`から作った場合を、上限2秒で比べた出力です。

```
ctx から作った: 0s context canceled
Background から作った: 2.001s context deadline exceeded
```

`ctx`から作ったほうは0秒で`context canceled`になり、`Background`から作ったほうは上限まで待ってから`context deadline exceeded`になっています。上限のcontextは、シグナルとは関係のない`context.Background()`から作ります。

### ErrServerClosedは正常終了の印

`Shutdown`を呼んだ後、`ListenAndServe`は`http.ErrServerClosed`（文字列は`http: Server closed`）を返します。`err != nil`だけで判定するとこれもエラーとして扱ってしまい、正常に止めたのに終了コード1で終わります。手順5のように`errors.Is(err, http.ErrServerClosed)`で除外します。

### portが使用中だとselectはerrCh側で抜ける

同じportで2つ目のサーバーを起動すると、`ListenAndServe`はすぐにエラーを返して`errCh`に送ります。`select`は`ctx.Done()`ではなく`errCh`の側で抜け、`Shutdown`を呼ばずにエラーを返します。

```
INFO admin-api listening
ERROR exited error="listen tcp :18080: bind: address already in use"
exit=1
```

`listening`のログは`ListenAndServe`を呼ぶ直前に出しているので、起動に失敗しても出力されます。このログだけを見て起動できたと判断しないよう注意が必要です。

### hijackされた接続はShutdownが待たない

[公式ドキュメント](https://pkg.go.dev/net/http#Server.Shutdown)によると、`Shutdown`はWebSocketのようなhijackされた接続を、閉じもしないし、終わるのを待ちもしません。WebSocketを扱うサーバーで停止を伝えたい場合は、`Server.RegisterOnShutdown`で`Shutdown`時に呼ばれる関数を登録し、その中で接続側に通知します。

## ECSで動かすときの注意

ECSでは、`ShutdownTimeout`をECSの停止タイムアウト（`stopTimeout`）より短くしておきます。

ECSはタスクを止めるとき、コンテナに停止シグナル（既定ではSIGTERM）を送り、タイムアウトを過ぎても終了しなければSIGKILLを送ります（[StopTask API Reference](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_StopTask.html)）。このタイムアウトの既定値は30秒で、コンテナ定義の`stopTimeout`で変更できます。Fargateでは最大120秒です（[タスク定義パラメータ](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html)）。EC2起動タイプでは、コンテナエージェントの`ECS_CONTAINER_STOP_TIMEOUT`でも既定値を変えられます。

SIGKILLはプロセス側で受け取って処理することができないので、SIGKILLが届いた時点で処理中のリクエストは切れます。`ShutdownTimeout`が`stopTimeout`より長いと、`Shutdown`が上限まで待っている途中でSIGKILLが届き、上限を設けた意味がなくなります。今回の実装では`ShutdownTimeout`が10秒なので、`stopTimeout`を指定せず既定の30秒のままにしておけば、SIGKILLより先に`Shutdown`の上限が来ます。

## まとめ

- graceful shutdownは、SIGTERMを受けたら新しい接続を断り、処理中のリクエストを返し終えてから止まる仕組み
- `main`は`os.Exit`だけを担当し、処理は`run() error`に書くと`defer`が確実に走る
- `signal.NotifyContext`でシグナルを`ctx`に変換し、`ListenAndServe`をgoroutineで起動して、`select`で`errCh`と`ctx.Done()`を待つ
- `Shutdown`には`context.Background()`から作った上限付きのcontextを渡し、戻った後に`<-errCh`で`ErrServerClosed`を確認する
- 実験では、gracefulありなら3秒かかるリクエストが200 OKで返り、なしでは空の応答で切れた
- ECSでは`ShutdownTimeout`を`stopTimeout`（既定30秒）より短くする
