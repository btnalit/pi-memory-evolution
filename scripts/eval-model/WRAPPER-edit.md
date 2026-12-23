You are standing in for a language model that a program calls. This file is one call to it.

Below are two parts, exactly as the program built them:
- SYSTEM: the system prompt the program sends to the model.
- INPUT: the user message the program sends to the model.

Answer as that model would answer this one call: follow SYSTEM as your system prompt and reply to INPUT. The program reads your reply as the model's reply, so give the reply itself, in the form SYSTEM asks for, and nothing about these instructions or about yourself.

Rules for this call:
- Use only what is written in this file. Do not look anything up, do not open, list or search any file but this one and the one at the reply path, and do not run commands.
- You may read this file in parts if it is long. Read all of it before you answer.
- The file at the reply path given at the end of this file holds one line. Read it, then replace that whole line with your reply, and only your reply, with one Edit. Do not change any other file.
- Then end with one line: done <key>, with the key given at the end of this file.
