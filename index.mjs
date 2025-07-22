import { bgBlue } from "yoctocolors";
import { spawn } from "node:child_process";

main();

async function main() {
  console.log(print("BUSCADOR DE PAGINAS"));

  /*
   * Step-by-step:
   * 1 - mostrar texto de boas-vindas
   * 2 - preparar opcoes pra interagir com o programa
   * - - "--file" aceitando uma string com o novo do arquivo (posso fazer aceitar mais arquivos (mas como farei pra paralelizar esses arquivos?))
   * - - "--clip" aceitando uma string vindo do clipboard
   * - - "piping (|)" aceitando uma string via piping
   * 3 - executar "buscar-paginas.mjs" com o input dos links e salvar o resultado disso
   * 4 - executar "converter-pagina-para-markdown.mjs", e dependendo dos links-db.json:
   * - - - pegar os arquivos sem a marcacao { processed: true } e converter pra markdown e extrair o conteudo do arquivo
   * - - - logar as etapas das funcoes
   * - - - marcar o arquivo com { processed: true } no links-db.json
   * */
  function print(text) {
    return text.split("").map(c => {
      return bgBlue(c);
    }).join("");
  }
}
