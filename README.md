# AgendaBarber na nuvem

Agendamento e gestão para barbearias, com contas de verdade: cada
barbearia cria a própria conta, tem o próprio link de agendamento e
vê somente os próprios dados. O cliente agenda pelo link e o
agendamento aparece na hora na agenda daquela barbearia, em qualquer
aparelho.

**Preço da assinatura: R$ 27/mês por barbearia.**
(A cobrança ainda não está integrada — a integração de pagamentos
vem depois.)

## O que o app faz

- **Cadastro e login** com e-mail ou celular + senha (senha guardada
  com hash scrypt, sessão por cookie).
- **Painel da barbearia:** Início, Agenda, Clientes, Serviços,
  Equipe (com comissões), Caixa (entradas/saídas/comissões a pagar),
  Relatórios e Ajustes (nome, WhatsApp e logomarca própria).
- **WhatsApp:** botões Confirmar e Lembrete em cada agendamento,
  abrindo o WhatsApp com a mensagem pronta (nome, serviço, data,
  hora e barbeiro).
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

## Stack

Node.js + Express + SQLite (`node:sqlite`, embutido no Node 22.5+).
Uma única aplicação, sem serviços externos pagos. O frontend é
servido pelo mesmo servidor.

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
- `DB_PATH` — caminho do arquivo SQLite (padrão `./agendabarber.db`).
- `NODE_ENV=production` — ativa cookie seguro (HTTPS).

## Deploy

### Render (recomendado para começar — plano gratuito)

1. Suba este projeto para um repositório Git (GitHub/GitLab).
2. No Render, crie um **Web Service** a partir do repositório.
   O arquivo `render.yaml` já descreve o serviço (Docker, plano
   gratuito). Ou suba o `Dockerfile` em qualquer hospedagem Docker.
3. O Render dá uma URL pública (ex.: `https://agendabarber.onrender.com`).
   O link de cada barbearia passa a ser
   `https://agendabarber.onrender.com/agendar/<slug>`.

> Atenção: no plano gratuito do Render o disco é efêmero — o
> arquivo `agendabarber.db` pode ser apagado quando o serviço
> reinicia. Para produção, use um disco persistente do Render ou
> um Postgres (troque a camada `db.js`).

### Docker

```bash
docker build -t agendabarber .
docker run -p 3000:3000 -v agendabarber-data:/app/data -e DB_PATH=/app/data/agendabarber.db agendabarber
```

## Próximos passos (não implementados aqui)

- Cobrança da assinatura de R$ 27/mês (Kiwify recorrente ou
  outro meio de pagamento) com bloqueio de conta inadimplente.
- Domínio próprio.
- Backup automático do banco.
- Recuperação de senha por e-mail/SMS.
