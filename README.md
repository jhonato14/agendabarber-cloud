# AgendaBarber na nuvem

Agendamento e gestão para barbearias, com contas de verdade: cada
barbearia cria a própria conta, tem o próprio link de agendamento e
vê somente os próprios dados. O cliente agenda pelo link e o
agendamento aparece na hora na agenda daquela barbearia, em qualquer
aparelho.

**Preço da assinatura: R$ 27/mês por barbearia.**
Conta nova tem **7 dias grátis**; depois, o acesso bloqueia até o
pagamento. A liberação é manual: o administrador (a conta do dono)
libera no painel, em Ajustes → Assinaturas, por +30 dias — e marca
contas como isentas quando quiser. A conta do dono é isenta para
sempre. O link de pagamento é a variável de ambiente `PAYMENT_URL`
(ainda sem valor — configurar no Render quando a assinatura da
Kiwify estiver criada); sem ela, a tela de bloqueio pede para falar
com o responsável. A liberação automática pelo e-mail do pagamento
ainda não está integrada.

## O que o app faz

- **Cadastro e login** com e-mail ou celular + senha (senha guardada
  com hash scrypt, sessão por cookie).
- **Assinatura (R$ 27/mês):** conta nova tem 7 dias grátis (o painel
  mostra "Teste grátis: X dias restantes"); depois, o painel e a
  página pública de agendamento bloqueiam até o pagamento. O dono
  entra normalmente para ver a tela de bloqueio e assinar; o login
  do barbeiro de conta bloqueada também fica bloqueado. O admin
  (Ajustes → Assinaturas) vê todas as contas com o status (em teste,
  pago até, bloqueado ou isento) e libera por +30 dias ou marca como
  isenta. A tela de bloqueio avisa para pagar com o mesmo e-mail do
  cadastro no app, para a liberação ser automática — com outro
  e-mail, a liberação é manual e pode demorar.
- **Painel da barbearia:** Início, Agenda, Clientes, Serviços,
  Equipe (com comissões), Caixa (entradas/saídas/comissões a pagar),
  Relatórios e Ajustes (nome, WhatsApp e logomarca própria).
- **WhatsApp:** botões Confirmar e Lembrete em cada agendamento,
  abrindo o WhatsApp com a mensagem pronta (nome, serviço, data,
  hora e barbeiro).
- **Itens extras no atendimento:** no agendamento, o botão "Itens"
  abre um modal com o serviço base e permite adicionar serviços ou
  produtos extras (ex.: o cliente agendou o corte e levou uma pomada),
  escolhendo da tabela de preços ou digitando nome e preço avulso,
  com quantidade. O total do atendimento é o serviço base + extras;
  a comissão do barbeiro é só sobre serviços (produto não entra).
  Não dá para mudar os itens de um agendamento cancelado ou com
  falta. A página pública de agendamento não muda: o cliente continua
  agendando um serviço só.
- **Página pública de agendamento** em `/agendar/<slug>`: mostra
  somente o nome/logomarca, os serviços, os barbeiros e os horários
  livres daquela barbearia (próximos 14 dias, sem domingo,
  09:00–18:30 a cada 30 min; ocupados e passados ficam bloqueados).
  O cliente escolhe serviço, barbeiro (ou sem preferência), dia e
  hora. O agendamento entra como "Agendado" **somente** na agenda
  daquela barbearia, o cliente é cadastrado automaticamente pelo
  celular, e a tela de confirmação oferece "Enviar pedido no
  WhatsApp" para a barbearia.
- **Bloco "Link de agendamento"** no Início, na Agenda e nos
  Ajustes, com o link completo e botões Copiar e Compartilhar.
- **Conta nova começa limpa:** só os serviços padrão, sem clientes,
  agendamentos ou dados de exemplo.

## Banco de dados (Neon Postgres — os dados sobrevivem aos deploys)

O app usa **Postgres na Neon** quando a variável `DATABASE_URL` está
definida, e **SQLite local** sem ela (desenvolvimento local). A troca
é automática, em `db.js`, e o servidor registra no log qual banco
está em uso.

- **Produção (Render):** `DATABASE_URL` é a connection string do
  projeto Neon, salva como variável de ambiente no serviço do
  Render. Com ela, os cadastros, agendamentos e logins ficam no
  Postgres da Neon e **não se perdem quando o app é atualizado** —
  era o problema do SQLite em disco efêmero no plano gratuito.
- **Local:** sem `DATABASE_URL`, o banco é o arquivo SQLite
  `agendabarber.db`, criado na primeira execução (mesmo
  comportamento de antes).
- O Neon suspende o banco após inatividade: a primeira requisição
  depois de um tempo parado pode demorar alguns segundos, até o
  banco acordar. É normal e não derruba o servidor.

## Stack

Node.js + Express + Postgres (`pg`) na nuvem, SQLite (`node:sqlite`,
embutido no Node 22.5+) como fallback local. Uma única aplicação,
sem serviços externos pagos além do plano gratuito da Neon. O
frontend é servido pelo mesmo servidor.

## Rodar localmente

```bash
npm install
npm start
```

Abra http://localhost:3000 — crie uma conta e use o link de
agendamento que aparece no painel. O banco é criado no arquivo
`agendabarber.db` na primeira execução.

Variáveis de ambiente:

- `PORT` — porta do servidor (padrão 3000).
- `DATABASE_URL` — connection string do Postgres (Neon). Com ela, o
  app usa o Postgres; sem ela, usa o SQLite local.
- `DB_PATH` — caminho do arquivo SQLite (padrão `./agendabarber.db`;
  só vale sem `DATABASE_URL`).
- `PAYMENT_URL` — link de pagamento da assinatura (Kiwify). É o
  destino do botão "Assinar por R$ 27/mês" na tela de bloqueio.
  Sem ela, o botão não aparece e a tela pede para falar com o
  responsável.
- `NODE_ENV=production` — ativa cookie seguro (HTTPS).

## Testes

```bash
npm test
```

Roda a suíte de testes HTTP duas vezes: contra Postgres emulado
em memória (`pg-mem`, sem precisar de banco real) e contra o
SQLite local. Cobre cadastro/login de dono e de barbeiro,
permissões do barbeiro, agendamento sem cadastrar o cliente antes,
agendamento público, cancelamento pelo link e isolamento entre
barbearias. Um terceiro passo (`test-postgres-real.js`) roda a mesma
suíte contra um Postgres de verdade quando `DATABASE_URL` estiver
definida (banco vazio) — e pula sem falhar quando não estiver.
O pg-mem NÃO reproduz erros do Postgres real, como o `? IS NULL`
sem contexto de tipo que quebrou o agendamento público no ar;
por isso, antes de um deploy com mudança de SQL, vale rodar a
suíte contra um Postgres real.

## Deploy

### Render (recomendado para começar — plano gratuito)

1. Suba este projeto para um repositório Git (GitHub/GitLab).
2. No Render, crie um **Web Service** a partir do repositório.
   O arquivo `render.yaml` já descreve o serviço (Docker, plano
   gratuito). Ou suba o `Dockerfile` em qualquer hospedagem Docker.
3. O Render dá uma URL pública (ex.: `https://agendabarber.onrender.com`).
   O link de cada barbearia passa a ser
   `https://agendabarber.onrender.com/agendar/<slug>`.
4. No painel do Render, crie um projeto gratuito na Neon e salve a
   connection string do banco como variável de ambiente
   `DATABASE_URL` no serviço (Environment → Add variable → "Save
   only", sem deploy). Sem ela, o app usa o SQLite em disco
   efêmero e os dados se perdem a cada deploy.

### Docker

```bash
docker build -t agendabarber .
docker run -p 3000:3000 -v agendabarber-data:/app/data -e DB_PATH=/app/data/agendabarber.db agendabarber
```

## Próximos passos (não implementados aqui)

- Liberação automática da assinatura pelo e-mail do pagamento
  (webhook da Kiwify ou outro meio de pagamento).
- Domínio próprio.
- Backup automático do banco.
- Recuperação de senha por e-mail/SMS.
