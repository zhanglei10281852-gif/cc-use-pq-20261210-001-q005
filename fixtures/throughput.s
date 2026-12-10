# Freestanding x86-64 sort-line controller for high-throughput, short cycles.
#
# This controller deliberately avoids libc: startup is three instructions, so a
# 64 KiB instruction trace still covers the whole scan round plus headroom. It
# implements the same probe contract, decision table and stdout protocol as
# fixtures/controller.c. Build variants are selected with FIRMWARE:
#   0 throughput-reference  reference decision table
#   1 throughput-rollout    same lanes, marks the reflective input uncertain
#   2 throughput-busy       same lanes and phase, extra in-round work on grams 913
#   3 throughput-halt       busy work then guest exit 71 mid-round on grams 913
#
# System calls only: write(1) and exit. Probe symbols stay in the full symtab.

#ifndef FIRMWARE
#define FIRMWARE 0
#endif

    .bss
    .lcomm obs, 8

    .text
.macro PROBE name
    .globl \name
    .type \name, @function
\name:
    incq obs(%rip)
    ret
    .size \name, .-\name
.endm

    PROBE cycle_begin
    PROBE valid_scan
    PROBE uncertain_scan
    PROBE battery_lane
    PROBE optical_lane
    PROBE mixed_lane
    PROBE review_lane
    PROBE route_commit
    PROBE cycle_end

# parse decimal NUL-terminated string in %rdi, return value in %rax.
    .type parse, @function
parse:
    xor %eax, %eax
1:  movzbl (%rdi), %ecx
    test %ecx, %ecx
    je 2f
    lea (%rax,%rax,4), %edx
    lea (%rdx,%rdx), %eax
    lea -48(%rcx), %ecx
    add %rcx, %rax
    inc %rdi
    jmp 1b
2:  ret
    .size parse, .-parse

# Spin %ecx down to zero; two guest instructions per iteration. Two variants
# spend extra instructions strictly inside the scan round.
.macro BUSY_WORK count
    mov $\count, %ecx
8:  dec %ecx
    jnz 8b
.endm

    .globl _start
    .type _start, @function
_start:
    mov 16(%rsp), %rdi        # argv[1] grams
    call parse
    mov %rax, %r12
    mov 24(%rsp), %rdi        # argv[2] millivolts
    call parse
    mov %rax, %r13
    mov 32(%rsp), %rdi        # argv[3] reflectance
    call parse
    mov %rax, %r14
    mov 40(%rsp), %rdi        # argv[4] readable ("0"/"1")
    movzbl (%rdi), %r15d
    cmp $49, %r15d
    sete %r15b
    movzbl %r15b, %r15d

    call cycle_begin

#if FIRMWARE == 2 || FIRMWARE == 3
    cmp $913, %r12
    jne 7f
  #if FIRMWARE == 3
    # Halt variant does a short stretch of extra in-round work then exits 71
    # before any scan-state probe: the open round stays below budget, so a
    # truncated or complete capture can observe the work but never adjudicate.
    mov $100, %ecx
10: dec %ecx
    jnz 10b
    mov $60, %rax
    mov $71, %rdi
    syscall
  #else
    BUSY_WORK 2000
  #endif
7:
#endif

    test %r15d, %r15d
    jz 6f
    cmp $200, %r12
    jge 3f
6:  call uncertain_scan
    call review_lane
    lea review_msg(%rip), %rsi
    mov $7, %rdx
    jmp 9f

3:
#if FIRMWARE == 1
    cmp $913, %r12
    jne 31f
    cmp $700, %r14
    jne 31f
    call uncertain_scan
    jmp 32f
31:
#endif
    call valid_scan
32:
    cmp $1499, %r13
    jle 4f
    call battery_lane
    lea battery_msg(%rip), %rsi
    mov $8, %rdx
    jmp 9f
4:  cmp $649, %r14
    jle 5f
    call optical_lane
    lea optical_msg(%rip), %rsi
    mov $8, %rdx
    jmp 9f
5:  call mixed_lane
    lea mixed_msg(%rip), %rsi
    mov $6, %rdx

9:  mov $1, %rax             # write(stdout, message, length)
    mov $1, %rdi
    syscall
    call route_commit
    call cycle_end
    xor %edi, %edi           # exit(0)
    mov $60, %rax
    syscall
    .size _start, .-_start

    .section .rodata
battery_msg: .asciz "battery\n"
optical_msg: .asciz "optical\n"
mixed_msg:   .asciz "mixed\n"
review_msg:  .asciz "review\n"
